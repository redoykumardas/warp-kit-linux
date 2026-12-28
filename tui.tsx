import { Plugin } from "@opencode/plugin/tui"

type WarpCommand =
  | "warpkit-warp-maintain"
  | "warpkit-warp-restart"
  | "warpkit-warp-dry"
  | "warpkit-autoreset"

export default Plugin.define({
  id: "warpkit.warp",
  setup(context) {
    const run = async (name: WarpCommand) => {
      const route = context.ui.router.current()
      if (route?.type !== "session" || !route.sessionID) {
        context.ui.toast.show({
          message: "Open a session to use WARP Kit",
          variant: "warning",
        })
        return
      }
      try {
        await context.client.session.command({ sessionID: route.sessionID, name, text: "" })
      } catch (error) {
        context.ui.toast.show({
          message: `WARP Kit command failed: ${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        })
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "warpkit.warp.maintain",
          title: "WARP Kit: in-place route maintenance",
          bind: "ctrl+w",
          palette: true,
          async run() {
            const confirmed = await context.ui.dialog.confirm({
              title: "WARP Kit",
              message: "Refresh WARP tunnel keys/route in place? OpenCode stays open; provider quotas are not changed.",
              label: { confirm: "Run", cancel: "Cancel" },
            })
            if (confirmed) await run("warpkit-warp-maintain")
          },
        },
        {
          id: "warpkit.warp.restart",
          title: "WARP Kit: route maintenance and restart OpenCode",
          palette: true,
          async run() {
            const confirmed = await context.ui.dialog.confirm({
              title: "WARP Kit",
              message: "Refresh the WARP route, then close this OpenCode process and reopen it?",
              label: { confirm: "Restart", cancel: "Cancel" },
            })
            if (confirmed) await run("warpkit-warp-restart")
          },
        },
        {
          id: "warpkit.warp.dry",
          title: "WARP Kit: dry run",
          palette: true,
          run: () => run("warpkit-warp-dry"),
        },
        {
          id: "warpkit.warp.autoreset",
          title: "Provider cooldown recovery: toggle (never rotates WARP)",
          palette: true,
          run: () => run("warpkit-autoreset"),
        },
      ],
    }))

    context.ui.slot({
      append: "home.footer.status",
      render: () => (
        <text
          style={{ fg: context.theme.text.base, underline: true }}
          onMouseDown={() => context.keymap.dispatch("warpkit.warp.maintain")}
        >
          {" ⟳ "}
        </text>
      ),
    })
  },
})
