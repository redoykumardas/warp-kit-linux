const plugin = require("@opencode/plugin")

// Supported GUI surface: gui/plugin.toml + this file. The host provides these
// services; verify the contract up front instead of silently swallowing a
// version mismatch. The RPC schema lives in rpc.cjs (single source of truth).
module.exports = plugin.defineWindow((ctx) => {
  if (!ctx || typeof ctx.GetService !== "function") {
    throw new Error("WARP Kit GUI: host context is missing GetService")
  }
  const Store = ctx.GetService("Store")
  const I18n = ctx.GetService("I18n")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")

  const requireMethods = (name, service, methods) => {
    if (!service) throw new Error(`WARP Kit GUI: host service ${name} is unavailable`)
    for (const method of methods) {
      if (typeof service[method] !== "function") {
        throw new Error(`WARP Kit GUI: host service ${name} is missing ${method}()`)
      }
    }
  }
  requireMethods("Store", Store, ["Value"])
  requireMethods("I18n", I18n, ["T"])
  requireMethods("Server", Server, ["RpcAsync", "RequestAsync", "EncodeUri"])
  requireMethods("Sessions", Sessions, ["Routed", "Open"])
  requireMethods("host context", ctx, ["CreateSignal", "AddCommand", "AddTitlebarItem"])

  // Persistent auto-reset flag. The store read can lag behind a write, so the
  // button renders from a plugin-local variable; the store is write-only
  // persistence and server RPC is the source of truth.
  const autoReset = Store.Value("autoReset", { enabled: false })

  const signal = ctx.CreateSignal()
  if (!signal || typeof signal.Fire !== "function" || typeof signal.Version !== "function") {
    throw new Error("WARP Kit GUI: host CreateSignal() does not return Fire()/Version()")
  }

  const t = (key, fallback) => {
    try {
      const value = I18n.T(key)
      if (typeof value === "string" && value.length) return value
    } catch (_) {}
    return fallback
  }

  // Surface failures to the developer console and, when the host exposes a
  // notification hook, to the user. Never fail silently.
  const report = (message, variant = "error") => {
    try { console.error(`[warp-kit] ${message}`) } catch (_) {}
    try {
      if (typeof ctx.Notify === "function") ctx.Notify({ message, variant })
      else if (typeof ctx.Toast === "function") ctx.Toast({ message, variant })
    } catch (_) {}
  }

  let autoOn = false
  const refresh = () => {
    try { signal.Fire() } catch (e) { report(`refresh failed: ${e && e.message ? e.message : e}`) }
  }

  const storeSet = (enabled) => {
    try {
      const s = autoReset
      if (s && typeof s.Set === "function") s.Set({ enabled })
      else if (s && typeof s.set === "function") s.set({ enabled })
      else if (s && typeof s.update === "function") s.update((draft) => { draft.enabled = enabled })
      else throw new Error("Store.Value object has no Set/set/update method")
      return true
    } catch (e) {
      report(`could not persist auto-reset setting: ${e && e.message ? e.message : e}`)
      return false
    }
  }

  const setBoth = (enabled) => {
    autoOn = enabled
    storeSet(enabled)
    refresh()
  }

  // RpcAsync returns ServerResponse: json is the FULL HTTP body, so the
  // method's value lives under output (or data.output for some endpoints).
  const payload = (result) => {
    if (!result || !result.json || typeof result.json !== "object") return null
    const json = result.json
    if (json.output !== undefined) return json.output
    if (json.data && typeof json.data === "object" && json.data.output !== undefined) return json.data.output
    return json
  }

  // Pull the real server flag once so ON/OFF starts correct.
  const sync = async () => {
    try {
      const result = await Server.RpcAsync("warp-kit.warp", "getAutoReset", {})
      const output = payload(result)
      if (output && typeof output.enabled === "boolean") {
        autoOn = output.enabled
        storeSet(output.enabled)
        refresh()
      } else {
        report("server returned an invalid getAutoReset response")
      }
    } catch (e) {
      report(`auto-reset state sync failed: ${e && e.message ? e.message : e}`)
    }
  }
  void sync()

  // Explicit in-place route maintenance. It never closes OpenCode and never
  // probes/changes provider quotas. RPC returns an explicit outcome; if RPC
  // itself is unavailable, fall back to the session command and surface any
  // failure instead of pretending success.
  const showResetOutcome = (outcome, message) => {
    const text = message || (outcome === "MAINTAINED"
      ? "WARP route maintenance complete."
      : outcome === "BUSY"
        ? "WARP route maintenance is already running."
        : "WARP route maintenance failed.")
    const variant = outcome === "MAINTAINED" ? "info" : outcome === "BUSY" ? "warning" : "error"
    report(text, variant)
    return { ok: outcome === "MAINTAINED", outcome, message: text }
  }

  const runReset = async () => {
    try {
      const result = await Server.RpcAsync("warp-kit.warp", "runReset", {})
      const output = payload(result)
      if (output && typeof output.ok === "boolean" && typeof output.outcome === "string") {
        return showResetOutcome(output.outcome, output.message)
      }
      if (result && result.ok === false) {
        return showResetOutcome("FAILED", "WARP Kit server rejected the route-maintenance request.")
      }
      return showResetOutcome("FAILED", "WARP Kit server returned an invalid route-maintenance response.")
    } catch (rpcError) {
      // RPC unavailable: try the explicit in-place maintenance command.
      try {
        const session = Sessions.Routed() || (Sessions.Open() || [])[0] || null
        if (!session || !session.id) {
          return showResetOutcome("FAILED", "Open a session or start the WARP Kit server to run route maintenance.")
        }
        const res = await Server.RequestAsync(
          "POST",
          `/api/session/${Server.EncodeUri(session.id)}/command`,
          { name: "warpkit-warp-maintain", text: "" },
        )
        if (res && res.ok) {
          return showResetOutcome("MAINTAINED", "WARP route maintenance requested.")
        }
        return showResetOutcome("FAILED", "WARP Kit command request failed.")
      } catch (cmdError) {
        const detail = cmdError && cmdError.message ? cmdError.message : String(cmdError)
        return showResetOutcome("FAILED", `WARP route maintenance failed: ${detail}`)
      }
    }
  }

  // Composer command
  ctx.AddCommand({
    id: "warp-reset",
    title: t("warpkit.warp", "WARP Kit route maintenance"),
    description: t("warpkit.warp.tooltip", "Explicit in-place WARP route maintenance (OpenCode stays open; provider quotas are never changed)"),
    bind: "ctrl+w",
    run: runReset,
  })

  // TitlebarItem — route-maintenance button
  ctx.AddTitlebarItem({
    id: "warp-reset",
    show: () => ({
      label: t("warpkit.warp", "WARP Kit route maintenance"),
      title: t("warpkit.warp.tooltip", "Explicit in-place WARP route maintenance (OpenCode stays open; provider quotas are never changed)"),
      icon: "warp-reset",
    }),
    run: runReset,
  })

  // TitlebarItem — provider-cooldown recovery toggle (never rotates WARP)
  ctx.AddTitlebarItem({
    id: "warp-autoreset",
    show: () => {
      // Reading Version() subscribes this show() to the signal.
      try { signal.Version() } catch (_) {}
      const on = autoOn
      return {
        label: on
          ? t("warpkit.autoreset.on", "WARP Kit cooldown recovery: ON")
          : t("warpkit.autoreset.off", "WARP Kit cooldown recovery: OFF"),
        title: t("warpkit.autoreset.tooltip", "When ON, provider quota cooldowns are respected and sessions wait for the documented reset without rotating WARP"),
        icon: on ? "warp-auto-on" : "warp-auto-off",
        pressed: on,
      }
    },
    run: async () => {
      const previous = autoOn
      const next = !previous
      setBoth(next)
      try {
        const result = await Server.RpcAsync("warp-kit.warp", "setAutoReset", { enabled: next })
        const output = payload(result)
        if (output && typeof output.enabled === "boolean") {
          autoOn = output.enabled
          storeSet(output.enabled)
          refresh()
        } else {
          throw new Error("invalid setAutoReset response")
        }
      } catch (e) {
        // Roll back the optimistic toggle: the server did not accept the
        // change, so the UI must not diverge from server state.
        setBoth(previous)
        report(`could not update cooldown recovery: ${e && e.message ? e.message : e}`)
      }
    },
  })
})
