/**
 * cheaproute OpenCode TUI plugin
 *
 * Shows the preferred upstream endpoint for the current session in the
 * prompt footer, next to the model and effort status.
 *
 * The router writes its decision to status.json; this plugin only reads it.
 * It never changes routing and stays empty when no decision is recorded for
 * the session or the selected model is not managed. The label is the
 * intended/pinned endpoint, which is the one that matters for the warm
 * prompt cache.
 */

import { createElement, insert, setProp } from "@opentui/solid";
import { Plugin } from "@opencode/plugin/tui";
import { loadOpencodeConfig } from "../config.js";
import { formatLabel } from "../label.js";
import { isNanoGPTProvider } from "../nanogpt.js";
import { backendStateDir } from "../paths.js";
import { readStatus } from "../state.js";

const plugin = Plugin.define({
  id: "cheaproute.status",
  setup(context) {
    const config = loadOpencodeConfig();
    if (!config.statusBar) return;

    const [state, update] = context.storage.memory("cheaproute-status", {
      initial: { openrouter: {}, nanogpt: {} },
    });

    let lastRaw = "";
    const refresh = () => {
      const next = {
        openrouter: readStatus().sessions,
        nanogpt: config.nanoGPT ? readStatus(backendStateDir("nanogpt")).sessions : {},
      };
      const raw = JSON.stringify(next);
      if (raw === lastRaw) return;
      lastRaw = raw;
      try {
        update((draft) => {
          draft.openrouter = next.openrouter;
          draft.nanogpt = next.nanogpt;
        });
      } catch {
        /* a torn status file must not break the footer */
      }
    };
    refresh();

    const tick = setInterval(refresh, 1000);
    if (tick && typeof tick.unref === "function") tick.unref();

    const labelFor = (sessionID) => {
      const current = context.ui.model.current();
      const nano = config.nanoGPT && isNanoGPTProvider(current?.providerID);
      if (current && !nano && current.providerID !== "openrouter") return "";
      const status = (nano ? state.nanogpt : state.openrouter)?.[sessionID];
      if (!status || !status.provider) return "";
      const modelID = current?.modelID;
      if (modelID && status.model && status.model !== modelID) return "";
      return formatLabel(config.label, status, config);
    };

    const renderLabel = (sessionID) => {
      const text = createElement("text");
      setProp(text, "fg", context.theme.text.base);
      setProp(text, "wrapMode", "none");
      setProp(text, "flexShrink", 0);
      insert(text, () => labelFor(sessionID));
      return text;
    };

    const dispose = context.ui.slot({
      after: "prompt.footer.status",
      render: (props) =>
        props.sessionID ? renderLabel(props.sessionID) : null,
    });

    return () => {
      clearInterval(tick);
      dispose();
    };
  },
});

export default plugin;
