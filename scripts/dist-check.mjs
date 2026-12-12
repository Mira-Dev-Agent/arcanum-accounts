// Fails when the committed dist differs from a fresh build of src, so a tag always ships the code it names.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const fresh = join(root, ".dist-check");
rmSync(fresh, { recursive: true, force: true });
execFileSync(
  process.execPath,
  [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", fresh],
  {
    cwd: root,
    stdio: "inherit",
  },
);

/** Every file under `dir`, as paths relative to it; empty when it doesn't exist. */
const files = (dir, base = dir) => {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path, base) : [relative(base, path)];
    })
    .sort();
};

const built = files(fresh);
const committed = files(join(root, "dist"));
const stale = [
  ...built.filter(
    (f) =>
      !committed.includes(f) ||
      readFileSync(join(fresh, f), "utf8") !== readFileSync(join(root, "dist", f), "utf8"),
  ),
  ...committed.filter((f) => !built.includes(f)),
];
rmSync(fresh, { recursive: true, force: true });
if (stale.length) {
  console.error(`dist is out of date; run npm run build:dist. Differs: ${stale.join(", ")}`);
  process.exit(1);
}
console.log("dist matches src");
