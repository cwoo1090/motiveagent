# Motive 테스트 봇 메뉴

텔레그램 테스트 봇에서 작업한 메뉴 기능의 소스 스냅샷입니다. 원래 프로젝트의 파일 경로를 사용합니다.

- 메뉴 항목과 사용 안내는 [research-menu.json](agent/lib/telegram/research-menu.json)에 있습니다.
- 텔레그램 채널의 명령 처리는 [telegram-pilot-channel.ts](agent/lib/telegram-pilot-channel.ts)에 있습니다.
- [투자자 토론](agent/lib/telegram/debate), [백테스트](agent/lib/backtest), [경영진 압박 면접](agent/lib/management-interview), [예약 Mini App](app/telegram/schedule) 코드가 포함되어 있습니다.
- 차트, 실적, 종목 비교는 메뉴 항목의 프롬프트를 채널에서 공통 리서치 흐름에 전달합니다.

이 브랜치의 목적은 메뉴 작업을 공유하는 것입니다. 빌드와 배포에는 로컬 Motive 런타임의 공통 모듈, 의존성 및 환경 설정이 추가로 필요합니다. 웹훅 스크립트는 현재 코드에 있는 운영 대상 확인을 그대로 사용합니다.
