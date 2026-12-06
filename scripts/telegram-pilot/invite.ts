import { open, unlink } from "node:fs/promises";
import { db } from "@db";
import { issueTelegramInvitation } from "@db/services/telegram-invitations";

async function issue() {
  const [username, output, ...extra] = process.argv.slice(2);
  if (!username || !output || extra.length) {
    console.error(
      "Usage: pnpm telegram:invite <Telegram username> <new private output file>"
    );
    process.exitCode = 1;
    return;
  }
  // Reserve the destination first; never replace a file or put the link in a log.
  const file = await open(output, "wx", 0o600);
  try {
    const token = await issueTelegramInvitation(username);
    await file.writeFile(
      `https://t.me/motivetesttestbot?start=${token}\n`,
      "utf8"
    );
    await file.sync();
  } catch (error) {
    await unlink(output);
    throw error;
  } finally {
    await file.close();
  }
  console.log("Created a two-hour private invitation in the requested file.");
}
try {
  await issue();
} catch {
  console.error(
    "Could not issue the invitation. Check the target database, unused output path and whether a current invitation or grant already exists."
  );
  process.exitCode = 1;
} finally {
  await db.$client.end();
}
