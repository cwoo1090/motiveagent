import { symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { LaunchOptions } from "playwright-core";

const require = createRequire(join(process.cwd(), "package.json"));
let linuxLaunch: Promise<LaunchOptions> | undefined;

async function prepareLinux(): Promise<LaunchOptions> {
  const { default: serverless } = await import("@sparticuz/chromium");
  const executablePath = await serverless.executablePath();
  // The Lambda font pack only covers Latin scripts. Register Korean fonts with
  // fontconfig so canvas labels and the DOM use the same fallback glyphs.
  await Promise.all(
    [
      require.resolve("@expo-google-fonts/nanum-gothic/400Regular/NanumGothic_400Regular.ttf"),
      require.resolve("@expo-google-fonts/nanum-gothic/700Bold/NanumGothic_700Bold.ttf"),
    ].map(async (font) => {
      try {
        await symlink(font, join(tmpdir(), "fonts", basename(font)));
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            error.code === "EEXIST"
          )
        )
          throw error;
      }
    })
  );
  return { executablePath, args: serverless.args };
}

export async function chartBrowserLaunchOptions(): Promise<LaunchOptions> {
  if (process.platform !== "linux") return { channel: "chrome" };
  linuxLaunch ??= prepareLinux();
  try {
    return await linuxLaunch;
  } catch (error) {
    linuxLaunch = undefined;
    throw error;
  }
}
