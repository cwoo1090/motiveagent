export async function postBrowserImage(
  send: typeof fetch,
  token: string,
  form: FormData,
  signal: AbortSignal
) {
  const file = form.get("document");
  const endpoint = `https://api.telegram.org/bot${token}/`;
  if (file instanceof File && ["image/jpeg", "image/png"].includes(file.type)) {
    const photo = new FormData();
    for (const [key, value] of form)
      photo.append(key === "document" ? "photo" : key, value);
    const response = await send(endpoint + "sendPhoto", {
      method: "POST",
      body: photo,
      signal,
      redirect: "error",
    });
    if (response.status !== 400 && response.status !== 413) return response;
  }
  return send(endpoint + "sendDocument", {
    method: "POST",
    body: form,
    signal,
    redirect: "error",
  });
}
