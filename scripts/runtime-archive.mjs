import { win32 } from "node:path";

// Git's tar interprets an absolute Windows drive prefix as a remote host.
// Use the inbox tar directly, even from a shell that prepends Git's tools.
export const runtimeTar = process.platform === "win32"
  ? win32.join(process.env.SystemRoot, "System32", "tar.exe")
  : "tar";
