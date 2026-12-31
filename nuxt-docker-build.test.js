// รัน: node --test nuxt-docker-build.test.js
// nuxt-swarm-deploy "docker_build": ใช้ Dockerfile ของโปรเจกต์ · ไม่ใส่ = พฤติกรรมเดิม (สร้าง Dockerfile ชั่วคราวแล้วลบ)
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

// docker ปลอม: build --output → วาง .output · cp → วาง .output · จดคำสั่ง build
const FAKE_DOCKER = `#!/bin/sh
case "$1" in
  build) echo "$*" >> "$BUILD_LOG"; ls "$PWD" >> "$BUILD_LOG"
    for a in "$@"; do case "$a" in *dest=*) d="\${a#*dest=}"; [ -n "$NO_OUTPUT" ] || { mkdir -p "$d/.output/server"; echo new > "$d/.output/server/index.mjs"; };; esac; done ;;
  create) echo id ;;
  cp) mkdir -p "$3/server"; echo new > "$3/server/index.mjs" ;;
esac
`;

function setup(config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nuxt-build-"));
  fs.mkdirSync(path.join(root, "bin"));
  fs.writeFileSync(path.join(root, "bin/docker"), FAKE_DOCKER, { mode: 0o755 });
  const cwd = path.join(root, "app/.deploy-x");
  fs.mkdirSync(path.join(cwd, "deploy/.output"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "deploy/.output/stale.js"), "old");
  fs.writeFileSync(path.join(cwd, "config.json"), JSON.stringify({ appBuild: "web", ...config }));
  fs.writeFileSync(path.join(cwd, ".env"), "A=deploy\n");
  fs.writeFileSync(path.join(root, "app/.env"), "A=dev\n");
  process.env.PATH = `${root}/bin:${process.env.PATH}`;
  process.env.BUILD_LOG = path.join(root, "log");
  process.chdir(cwd);
  return { cwd, app: path.join(root, "app"), log: () => fs.readFileSync(path.join(root, "log"), "utf8") };
}
const Local = require("./nuxt-swarm-deploy/methods-local.js");
const tar = (cwd) => execFileSync("tar", ["tzf", path.join(cwd, "output.tar.gz")], { encoding: "utf8" });

test("docker_build: ใช้ Dockerfile ของโปรเจกต์ · .env ส่งเป็น secret · ไม่แตะไฟล์ใน app · ไม่มีของค้างรอบก่อน", async () => {
  const t = setup({ docker_build: { dockerfile: "Dockerfile.deploy" } });
  const before = fs.readdirSync(t.app).sort();
  assert.strictEqual(await Local.build(), true);
  assert.match(t.log(), /--platform linux\/amd64 -f Dockerfile\.deploy --secret id=dotenv,src=\S+\/\.deploy-x\/\.env --target output/);
  assert.match(tar(t.cwd), /\.output\/server\/index\.mjs/);
  assert.doesNotMatch(tar(t.cwd), /stale/);
  assert.deepStrictEqual(fs.readdirSync(t.app).sort(), before);
  assert.strictEqual(fs.readFileSync(path.join(t.app, ".env"), "utf8"), "A=dev\n");
});

test("docker_build: build แล้วไม่มี .output = ล้ม ไม่ส่งของเก่า", async () => {
  const t = setup({ docker_build: true });
  process.env.NO_OUTPUT = "1";
  try { assert.strictEqual(await Local.build(), false); } finally { delete process.env.NO_OUTPUT; }
  assert.strictEqual(fs.existsSync(path.join(t.cwd, "output.tar.gz")), false);
});

test("ไม่ใส่ docker_build = แบบเดิม (Dockerfile ชั่วคราว แล้วลบ)", async () => {
  const t = setup({});
  assert.strictEqual(await Local.build(), true);
  assert.doesNotMatch(t.log(), /-f |--target/);
  assert.match(t.log(), /^Dockerfile$/m);
  assert.strictEqual(fs.existsSync(path.join(t.app, "Dockerfile")), false);
  assert.match(tar(t.cwd), /index\.mjs/);
});
