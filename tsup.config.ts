import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/node.ts"],
  format: ["esm", "cjs"],
  dts: { compilerOptions: { types: ["node"] } },
  clean: true,
  target: "es2022",
});
