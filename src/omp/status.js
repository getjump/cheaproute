/**
 * cheaproute omp status extension.
 *
 * Reads the router's decision and calls `ctx.ui.setStatus("cheaproute", ...)`,
 * which omp renders in the TUI status area. The decision is read from
 * status.json, so the label survives a reload and can be inspected from a
 * shell with `cheaproute status`.
 *
 * Fail-open: a missing or torn state file simply clears the slot.
 */

import { loadOmpConfig } from "../config.js";
import { formatLabel } from "../label.js";
import { isNanoGPTProvider } from "../nanogpt.js";
import { backendStateDir } from "../paths.js";
import { latestStatus, readStatus } from "../state.js";

const STATUS_KEY = "cheaproute";
const EVENTS = ["session_start", "agent_start", "agent_end"];

function currentSessionID(ctx) {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id ? id : null;
  } catch {
    /* session replacement can invalidate the manager */
    return null;
  }
}

function currentProvider(ctx) {
  try {
    return ctx?.model?.provider || ctx?.model?.providerID || null;
  } catch {
    /* model getters can throw during session replacement */
    return null;
  }
}

/**
 * The label for one context. A known session only shows its own row; the
 * newest omp row is a fallback for contexts without a session id.
 */
export function statusText(ctx, config, sessions) {
  const provider = currentProvider(ctx);
  const nano = isNanoGPTProvider(provider) && config.nanoGPT;
  if (provider && provider !== "openrouter" && !nano) return "";
  sessions ??= readStatus(backendStateDir(nano ? "nanogpt" : "openrouter")).sessions;
  const sessionID = currentSessionID(ctx);
  const row = sessionID
    ? sessions[sessionID]?.provider
      ? sessions[sessionID]
      : null
    : latestStatus(sessions, "omp");
  return row ? formatLabel(config.label, row, config) : "";
}

export function createStatusExtension(pi) {
  const config = loadOmpConfig();
  if (!config.status) return;

  let ctx = null;
  let last = null;

  const update = () => {
    const setStatus = ctx?.ui?.setStatus;
    if (typeof setStatus !== "function") return;
    const text = statusText(ctx, config);
    if (text === last) return;
    last = text;
    try {
      setStatus(STATUS_KEY, text || undefined);
    } catch {
      /* optional UI surface */
    }
  };

  const onEvent = (_event, eventCtx) => {
    if (eventCtx) ctx = eventCtx;
    update();
  };

  for (const name of EVENTS) {
    try {
      pi.on(name, onEvent);
    } catch {
      /* future/unknown event names must not disable the extension */
    }
  }

  const timer = setInterval(update, 1000);
  if (timer && typeof timer.unref === "function") timer.unref();
  update();
}

export default createStatusExtension;
