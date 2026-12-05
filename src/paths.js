/**
 * Filesystem locations. Every path is overridable with an environment
 * variable so the installer can be exercised against a sandbox HOME.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const APP = "cheaproute";

export function home() {
  return process.env.HOME || homedir();
}

export function configHome() {
  return process.env.XDG_CONFIG_HOME || join(home(), ".config");
}

export function stateHome() {
  return process.env.XDG_STATE_HOME || join(home(), ".local", "state");
}

export function dataHome() {
  return process.env.XDG_DATA_HOME || join(home(), ".local", "share");
}

export function configDir() {
  return join(configHome(), APP);
}

export function configPath() {
  return process.env.CHEAPROUTE_CONFIG || join(configDir(), "config.json");
}

export function stateDir() {
  return process.env.CHEAPROUTE_STATE || join(stateHome(), APP);
}

export function backendStateDir(backend, root = stateDir()) {
  return backend === "nanogpt" ? join(root, "nanogpt") : root;
}

export function installDir() {
  return process.env.CHEAPROUTE_INSTALL_DIR || join(dataHome(), APP);
}

export function runtimeDir() {
  return join(installDir(), "runtime");
}

export function opencodeDir() {
  return process.env.OPENCODE_CONFIG_DIR || join(configHome(), "opencode");
}

export function opencodeConfigPath() {
  const jsonc = join(opencodeDir(), "opencode.jsonc");
  const json = join(opencodeDir(), "opencode.json");
  return existsSync(jsonc) ? jsonc : existsSync(json) ? json : jsonc;
}

export function ompDir() {
  return process.env.OMP_HOME || join(home(), ".omp");
}

export function ompAgentDir() {
  return join(ompDir(), "agent");
}

export function ompHooksDir() {
  return join(ompAgentDir(), "hooks", "pre");
}

export function ompExtensionsDir() {
  return join(ompAgentDir(), "extensions");
}

export function hermesHome() {
  return process.env.HERMES_HOME || join(home(), ".hermes");
}

export function hermesPluginDir() {
  return join(hermesHome(), "plugins", APP);
}
