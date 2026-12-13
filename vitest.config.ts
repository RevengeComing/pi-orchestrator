import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["packages/*/test/**/*.test.ts", "tools/probes/test/**/*.test.mjs"],
		environment: "node",
	},
});
