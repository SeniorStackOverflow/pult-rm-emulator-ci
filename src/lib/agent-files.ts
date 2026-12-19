import { readFile } from "node:fs/promises";
import path from "node:path";

export async function readAgentFile(
  name: "pult_agent.py" | "install.sh" | "bridge_agent.py",
): Promise<string> {
  const file = path.join(process.cwd(), "companion", name);
  return readFile(file, "utf8");
}

export async function readSdkFile(name: "PultClient.java" | "PultActions.java" | "README.md"): Promise<string> {
  const file = path.join(process.cwd(), "sdk", "android", name);
  return readFile(file, "utf8");
}
