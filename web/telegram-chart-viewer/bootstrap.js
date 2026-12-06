// Static module dependencies can fail before viewer.js has a chance to render an error.
try {
  await import("./viewer.js");
} catch {
  const status = document.getElementById("status");
  if (status)
    status.textContent =
      "차트 화면을 불러오지 못했어요. 대화에서 차트를 다시 열어 주세요.";
}
