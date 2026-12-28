// Shared RPC contract between the server part (index.mjs) and the GUI part
// (gui/init.js). CommonJS on purpose: the GUI part is a raw .cjs/.js file
// loaded without a bundler, so it can only require() this file.
// This file is the single source of truth for the RPC method/schema surface.
const { Rpc } = require("@opencode/plugin/rpc")

const AutoResetState = {
  type: "object",
  properties: { enabled: { type: "boolean" } },
  required: ["enabled"],
  additionalProperties: false,
}

const RunResetResult = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    busy: { type: "boolean" },
    outcome: { type: "string", enum: ["MAINTAINED", "BUSY", "FAILED"] },
    message: { type: "string" },
  },
  required: ["ok", "busy", "outcome", "message"],
  additionalProperties: false,
}

const WarpControl = Rpc.define({
  id: "warp-kit.warp",
  methods: {
    getAutoReset: {
      input: { type: "object", additionalProperties: false },
      output: AutoResetState,
    },
    setAutoReset: {
      input: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
        additionalProperties: false,
      },
      output: AutoResetState,
    },
    runReset: {
      input: { type: "object", additionalProperties: false },
      output: RunResetResult,
    },
  },
  events: {},
})

module.exports = { WarpControl }
