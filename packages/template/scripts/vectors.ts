import { writeFileSync } from "node:fs";
import { makeVectors } from "../src/vectors.ts";

const out = new URL("../../../vectors/render.json", import.meta.url);
writeFileSync(out, JSON.stringify(await makeVectors(), null, 2) + "\n");
console.log("wrote", out.pathname);
