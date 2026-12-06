# 텔레그램 운영 전환과 검증

대상은 Vercel `Motive / motive-bot`, 운영 주소는 `https://motive-bot.vercel.app`, 봇은 `@motivetesttestbot`이다. 저장소 루트에서 다음 명령을 실행한다. `status`는 Telegram 설정을 조회하고, `prepare`는 수신기를 검사한다. 두 명령 모두 사용자에게 메시지를 보내지 않는다.

## 전환 준비

`TELEGRAM_BOT_TOKEN`과 `TELEGRAM_WEBHOOK_SECRET_TOKEN`을 운영 프로젝트와 동일한 비밀 저장소에서 환경변수로 주입한다. 철우님의 Mac에서 최초 파일럿의 자격증명을 사용할 때는 zsh에서 아래처럼 읽는다. 비밀값을 교체했다면 운영 비밀 저장소의 값을 사용한다.

```zsh
set +x
pilot_dir="$HOME/.local/state/openinstinct/telegram-phone-runtime"
export TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET_TOKEN TELEGRAM_PILOT_CHAT_ID
TELEGRAM_BOT_TOKEN="$(security find-generic-password -s motive-telegram-pilot -a motivetesttestbot -w)"
TELEGRAM_WEBHOOK_SECRET_TOKEN="$(<"$pilot_dir/webhook-secret")"
TELEGRAM_PILOT_CHAT_ID="$(jq -er '.userId' "$pilot_dir/pair.json")"
python3 scripts/telegram-pilot/webhook.py status
python3 scripts/telegram-pilot/webhook.py prepare
```

`prepare`가 운영 health의 `ready`, 서명 없는 POST의 401, 서명한 빈 POST의 200을 확인해야 한다. 운영 웹훅 주소에 로그인 화면이나 리디렉션이 나타나면 대상 별칭과 배포 보호 설정을 점검한다.

## 첫 전환

1. 페어링된 사용자가 마지막 질문의 답을 받았는지 확인하고 잠깐 입력을 멈춘다. `status`에서 미처리 업데이트가 0건인지 확인한다. 기존 차트 뷰어와 터널은 이전 메시지의 링크를 계속 서비스한다.
2. 아래 명령으로 현재 수신기의 잠금과 PID를 확인하고 수신기만 일시 정지한다. 로컬 앱은 계속 실행되므로 접수된 작업이 마무리될 수 있다. `lsof`가 한 개의 node 프로세스를 찾고 해당 프로세스의 작업 디렉터리가 기존 텔레그램 파일럿 checkout인지 확인한다.

   ```zsh
   tmux -L motive-phone-live list-panes -a -F '#{session_name} #{pane_pid}'
   relay_pid="$(lsof -t "$pilot_dir/pair.json.lock")"
   ps -p "$relay_pid" -o pid=,comm=
   lsof -a -p "$relay_pid" -d cwd
   kill -STOP "$relay_pid"
   ```

3. 운영 웹훅을 등록한다. 도구는 메시지와 승인 버튼 콜백을 구독하고 동시 전달 수를 1로 설정한다. 대기 업데이트는 보존한다. 등록 도중 네트워크가 끊기면 `status`로 실제 대상을 읽고 다음 동작을 결정한다.

   ```zsh
   python3 scripts/telegram-pilot/webhook.py set
   python3 scripts/telegram-pilot/webhook.py status
   ```

4. 아래 실사용 검증을 진행한다. 성공 후 일시 정지한 relay는 종료 신호를 받은 뒤 재개하여 종료할 수 있게 한다. 로컬 런처는 relay 종료 시 자체 개발 서버와 함께 종료된다. `lsof "$pilot_dir/pair.json.lock"`에 열린 파일이 없어야 한다.

   ```zsh
   kill -TERM "$relay_pid" && kill -CONT "$relay_pid"
   unset TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET_TOKEN TELEGRAM_PILOT_CHAT_ID
   ```

## 복구

첫 계정만 사용 중이고 로컬 수신기로 돌아가야 하면 같은 환경에서 다음을 실행한다. 등록 여부가 불확실할 때도 삭제 결과와 상태 확인 후에 폴링을 재개한다. `remove`는 이 프로젝트의 웹훅만 해제하며 대기 업데이트를 보존한다.

```zsh
python3 scripts/telegram-pilot/webhook.py remove
python3 scripts/telegram-pilot/webhook.py status
```

`polling`이 표시되면 잠금 파일의 소유자가 일시 정지해 둔 relay인지 확인한 뒤 `kill -CONT "$relay_pid"`를 실행한다. 이미 종료한 경우 최초 파일럿 Mac에서 아래와 같이 다시 실행한다. health 200, 잠금 파일의 소유 프로세스, 실제 다음 질문의 답변까지 확인한다.

```zsh
tmux -L motive-phone-live new-session -d -s live \
  "$HOME/.nvm/versions/node/v24.22.3/bin/node" "$pilot_dir/launch.mjs" live
curl --fail --silent http://127.0.0.1:4387/eve/v1/health
lsof "$pilot_dir/pair.json.lock"
```

두 번째 사용자를 초대한 후에는 기존 단일 계정용 relay가 다른 사용자의 업데이트를 무시하고 오프셋을 진행한다. 이 단계의 복구 대상은 같은 DB·초대 목록을 사용하는 검증된 Vercel 배포다. 웹훅은 운영 별칭을 유지하고 배포만 롤백한다. 운영에 생성한 예약은 Vercel에서 계속 실행되므로 수신 경로를 로컬로 되돌릴 때는 테스트로 생성한 예약의 상태도 확인한다.

## 테스트 사용자 초대

운영 앱 환경변수가 주입된 터미널에서 `pnpm telegram:invite <텔레그램_사용자_이름> <새_파일_경로>`를 실행한다. 생성되는 파일은 소유자만 읽을 수 있다. 파일 안의 링크를 지정된 사람에게 비공개로 전달한다. 링크는 두 시간 동안 한 번 사용할 수 있다. 수신자가 Telegram에서 열고 **시작**을 누르면 봇이 보낸 사람의 사용자 이름을 확인하고 숫자 계정 ID에 초대를 연결한다. 이후 사용자 이름을 바꿔도 같은 계정으로 사용할 수 있다. 다른 사용자가 열거나 사용 기한이 지난 링크는 계정을 등록하지 않는다. 기한이 지난 미사용 초대는 같은 명령과 새 파일 경로로 다시 발급한다.

숫자 계정 ID를 이미 확인한 경우에는 `TELEGRAM_ALLOWED_USER_IDS`에 등록한 뒤 배포할 수도 있다. 사용자는 봇과의 개인 대화에서 `/id`로 자신의 숫자 ID를 확인한다.

## 실사용 완료 기준

| 검증        | 사용자 동작과 관측할 결과                                                                                                                                                                                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 질문과 차트 | 철우님이 개인 대화에서 종목과 기간을 지정해 차트를 요청한다. 원래 대화에 답변과 **차트 열기** 버튼이 한 번 도착하고, 실제 Telegram에서 버튼을 누르면 해당 종목·기간의 캔들이 표시돼야 한다. 사용자 화면 또는 해당 시각의 인증된 차트 데이터 200과 사용자 확인을 기록한다.                                                                                       |
| 메모리      | 테스트 계정 하나로 기존 개인 채팅에서 서로 다른 두 종목의 조사 질문을 남긴다. 메시지 사이에 다른 질문을 섞고 과거 조사 기준을 다시 물어 정확히 이어지는지 확인한다. 마지막 활동 후 15분이 지나고 드리밍이 완료되면 같은 Eve 세션의 서로 다른 두 메모와 원문 발언이 연결에 인용됐는지 확인한다. 별도 테스트 계정에는 첫 계정의 메모와 원문이 보이지 않아야 한다. |
| Python      | 개인 대화에서 명시적으로 Python 계산을 요청한다. 예를 들어 100, 110, 99의 연속 수익률을 물어보고 답변의 10%, −10%와 같은 turn의 성공한 Python 도구 호출을 함께 확인한다.                                                                                                                                                                                        |
| 초대와 예약 | 두 사용자 모두 본인 계정으로 봇과 개인 대화를 시작한다. 각 사용자가 서로 다른 제목·시간의 테스트 검토를 예약한다. 정해진 시간이 지나서 각각 자기 대화로 결과가 한 번만 도착하는지, 상대방의 예약·대화·리서치 메모·차트 데이터에 접근할 수 없는지 확인한다.                                                                                                      |

실제 배포, 테스트 시간, A/B 계정별 결과와 수신 시각을 기록한다. `getWebhookInfo`와 health는 연결 상태만 보여준다. 화면 확인 전에는 실제 차트 열람을 완료로 표시하지 않는다. 보고서에는 토큰, 원문 Telegram initData, 사용자 대화 내용이 담긴 로그를 싣지 않는다. 질문은 chat ID와 message ID로 Eve의 최근 요청 범위에서 중복 접수를 막는다. Telegram은 답변 발송의 정확히 한 번 전달을 보장하지 않으므로 실제 대화에서 답변 개수도 확인한다. Telegram의 재전송, 허용 업데이트와 대기열 동작은 [Bot API 문서](https://core.telegram.org/bots/api#setwebhook)를 따른다.

## 초대된 사용자 기능

- `/help`에서 사용법을 확인한다. 사진·파일의 설명란에 질문을 적거나 파일만 보낸 뒤 이어서 질문할 수 있다. 파일 또는 공개 표를 비교·계산할 때는 작업 중인 대화에 다시 접근할 수 있는 원자료를 사용한다.
- 원래 봇 메시지에 답장해 발견 내용을 수정하거나 차트를 다시 요청한다. 이전 차트 버튼도 계속 사용할 수 있다. 웹 로그인과 텔레그램 숫자 계정은 각각 별도 작업공간이므로 웹에서 보던 차트와 노트는 텔레그램에 나타나지 않는다.
- 공시 비교 등 긴 조사에서는 작업을 등록하는 즉시 메인의 접수 메시지 전송과 워커의 조사를 함께 시작한다. 접수 메시지가 먼저 보이고, 조사가 끝나면 결과가 원래 질문에 답장으로 도착한다. 조사 중에는 `/tasks`로 상태를 확인한다. 중지는 `/stop`을 사용하고, 여러 작업 중 하나를 지정할 때는 작업 ID를 붙인다.
- 예약 검토는 생성한 대화의 토픽으로 돌아온다. 직접 요청한 예약은 예약 관리 기능에서 변경하거나 취소한다.

### 자동 후속 알림

`MOTIVE_PROACTIVE_REVIEW=1`인 운영 환경에서는 허용된 개인 계정의 자동 후속 알림이 기본으로 켜진다. 기존 사용자는 적용 시점부터, 신규 사용자는 초대를 수락하고 대화를 시작한 시점부터 새 조사에 관한 후속 소식을 받을 수 있다. 공시 수집은 `MOTIVE_DART_RESEARCH=1`도 필요하다. 활성화할 때 지난 대화를 다시 가져오거나 과거 알림을 일괄 발송하지 않는다.

- `/alerts`는 현재 계정의 설정을 보여준다.
- `/alerts_off`는 자동 후속 알림을 끄고 선택을 저장한다. 이후 질문을 보내도 꺼진 상태가 유지된다.
- `/alerts_on`은 자동 후속 알림을 다시 켠다. 다시 켠 시점부터 새 알림이 대상이 된다.

초대 링크가 만료되기 전에 수락한 계정은 숫자 ID로 권한이 유지된다. 실제 발송 시점에도 초대 권한과 현재 알림 설정을 확인한다. 웹앱에서 후속 알림을 받으려면 해당 웹 계정으로 워크스페이스에서 별도로 켠다.
