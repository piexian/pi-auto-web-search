import { execFileSync } from "node:child_process";

/** tarball 里允许的文件：运行所需的 extensions/、src/ 与 package 元数据。 */
const ALLOWED_FILES = ["package.json", "README.md", "README_EN.md", "CHANGELOG.md", "LICENSE"];

const ALLOWED_DIRS = ["extensions/", "src/"];

function fail(message) {
	console.error(message);
	process.exit(1);
}

const report = JSON.parse(
	execFileSync("npm", ["pack", "--dry-run", "--json"], { encoding: "utf8" }),
);

// npm 12 起按包名返回对象，更早的版本返回数组。
const pack = Array.isArray(report) ? report[0] : Object.values(report)[0];
const paths = pack.files.map((file) => file.path);

const unexpected = paths.filter(
	(path) => !ALLOWED_FILES.includes(path) && !ALLOWED_DIRS.some((dir) => path.startsWith(dir)),
);
if (unexpected.length > 0) fail(`tarball 里有不该发布的文件：\n${unexpected.join("\n")}`);

const required = ["package.json", "README.md", "README_EN.md", "CHANGELOG.md", "LICENSE", "extensions/web-search.ts"];
const missing = required.filter((path) => !paths.includes(path));
if (missing.length > 0) fail(`tarball 里缺少文件：\n${missing.join("\n")}`);

if (!paths.some((path) => path.startsWith("src/"))) fail("tarball 里缺少 src/");

console.log(`tarball 正常：${paths.length} 个文件，${pack.size} 字节`);
for (const path of paths) console.log(`  ${path}`);
