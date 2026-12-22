// Scan tracked source, installed dependencies in the lock, and any supplied production outputs.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const read = file => readFileSync(file, "utf8");
const manifest = JSON.parse(read("package.json"));
const isConsole = manifest.name === "waap";
const kit = isConsole ? "vendor/topomare-ui" : "packages/ui";
const retired = /@(?:mui|material|material-ui|ant-design-icons|m3(?:-ui)?|ant-design|ant-design-vue)\/|\b(?:antd(?:-mobile|-vue)?|ant[- ]design|m3-ui|materialcn|material[-_ ]?(?:design|3|ui|icons?|symbols|components|color-utilities)|icons-material|Mui(?:Button|SvgIcon|Typography|Paper|Input|Box|Dialog)\w*|breeze)\b|(?:^|[\s"'\x60.])ant-[a-z]|--(?:m3|ant)-|data-skin\b|dataset\.skin\b/i;
const retiredComponent = /\b(?:Form\.Item|Typography\.(?:Text|Title|Paragraph|Link)|List\.Item|Descriptions\.Item|Empty\.PRESENTED_IMAGE_SIMPLE|Input\.(?:TextArea|Password|Search)|App\.useApp|ConfigProvider)\b/;
const retiredApi = /\b(?:confirmLoading|okButtonProps|cancelButtonProps|destroyOnHidden|destroyOnClose|optionLabelProp|labelInValue|dropdownRender|valuePropName|validateFields|showUploadList|showSizeChanger|resizableTextArea)\b|\bmode\s*=\s*["'](?:tags|multiple)["']/;
const retiredToken = /--ui-(?:on-surface|surface-container|primary-container)|\btext-headline-(?:sm|md|lg)\b/;
const source = /\.(?:[cm]?[jt]sx?|css|scss|less|html?|json|md|svg|ftl|ya?ml|sh|sql)$|(?:^|\/)Dockerfile(?:\.|$)/;
let count = 0;
function check(name, content) {
  count++;
  const match = retired.exec(name) ?? retired.exec(content) ?? retiredComponent.exec(content) ??
    (/\.(?:tsx?|jsx?|m?js|css)$/.test(name) ? retiredApi.exec(content) ?? retiredToken.exec(content) : null);
  if (match) {
    console.error(name + " contains retired UI syntax " + JSON.stringify(match[0]));
    process.exitCode = 1;
  }
}
function walk(dir, visit) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) walk(file, visit);
    if (entry.isFile()) { if (retired.test(entry.name)) check(file, ""); visit(file); }
  }
}
const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 8 << 20 }).split("\0");
for (const path of paths) {
  if (retired.test(path)) check(path, "");
  if (!source.test(path) || !existsSync(path) || !lstatSync(path).isFile()) continue;
  // Applied database history is immutable. Only the original table definition used legacy enum values.
  if (path === "db/migrations/098_user_appearance_profiles.sql" || path === "scripts/check-ui-boundary.mjs") continue;
  check(path, read(path));
}
for (const output of process.argv.slice(2)) {
  if (!existsSync(output)) throw new Error("Missing UI build " + output);
  walk(output, file => { if (source.test(file)) check(file, read(file)); });
}
if (isConsole) {
  const hash = createHash("sha256");
  const files = [];
  walk(kit + "/src", file => files.push(file));
  for (const file of [kit + "/package.json", ...files.sort()]) {
    hash.update(file.slice(kit.length + 1)).update("\0").update(readFileSync(file)).update("\0");
  }
  const stamp = "@topomare/ui " + JSON.parse(read(kit + "/package.json")).version + " " + hash.digest("hex").slice(0, 16);
  if (read(kit + "/KIT_STAMP").split("\n")[0] !== stamp) throw new Error("Resync the platform UI source");
  const pin = JSON.parse(read("vendor/topomare/archive-ui.json"));
  const file = "vendor/topomare/" + pin.tarball;
  const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (manifest.dependencies["@topomare/archive-ui"] !== "file:" + file || digest !== pin.sha256 ||
      !pin.tarball.endsWith("." + digest.slice(0, 12) + ".tgz")) throw new Error("Archive pin differs from dependency");
  check(file + ".js", execFileSync("tar", ["-xOzf", file], { encoding: "utf8", maxBuffer: 32 << 20 }));
} else {
  execFileSync(process.execPath, ["scripts/sync-identity-theme.mjs", "--check"]);
}
console.log("Inspected " + count + " UI source and output files");
