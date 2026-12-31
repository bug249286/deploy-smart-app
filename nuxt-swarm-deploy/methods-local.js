const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs-extra");
const rimraf = require("rimraf");

/** tag ของ node ใน DockerfileProduction ของ deploy folder เช่น "24.19.0-alpine3.23" — ไม่มี = null */
function runtimeNodeTag(deployDir) {
  try {
    const df = fs.readFileSync(path.join(deployDir, "DockerfileProduction"), "utf8");
    const m = df.match(/^\s*FROM\s+node:(\S+)/m);
    return m ? m[1] : null;
  } catch (e) {
    return null;
  }
}

// หา Node version ให้ตรงกับโปรเจ็ค: config.nodeVersion > DockerfileProduction (runtime) > .nvmrc/.node-version > engines.node > default 22
// คืนเป็น tag ของ official image: tag เต็มจาก runtime (เช่น "24.19.0-alpine3.23") หรือ major (เช่น "22" → node:22-alpine)
function resolveNodeVersion(appDir, config, deployDir) {
  const pickMajor = (s) => {
    const m = String(s).match(/\d+/);
    return m ? m[0] : null;
  };
  // 1) override ชัดเจนใน config (รับค่าตามที่ผู้ใช้ใส่ เช่น "22" หรือ "22.12")
  if (config && config.nodeVersion) return String(config.nodeVersion).trim();
  // 1.5) image ที่รันจริง: FROM node:<tag> ใน DockerfileProduction ของ deploy folder (build = runtime ตรงรุ่น)
  const runtimeTag = runtimeNodeTag(deployDir);
  if (runtimeTag) return runtimeTag;
  // 2) .nvmrc / .node-version
  for (const f of [".nvmrc", ".node-version"]) {
    const p = path.join(appDir, f);
    if (fs.existsSync(p)) {
      const v = pickMajor(fs.readFileSync(p, "utf8"));
      if (v) return v;
    }
  }
  // 3) package.json -> engines.node (เช่น ">=22.12.0", "^20.19", "22.x")
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8"));
    if (pkg.engines && pkg.engines.node) {
      const v = pickMajor(pkg.engines.node);
      if (v) return v;
    }
  } catch (e) {}
  // 4) default
  return "22";
}

// Dockerfile/.dockerignore สำหรับ build .output ฝั่ง local — ถูกสร้างชั่วคราวที่ root ของ app
// ตอน build แล้วลบทิ้งทันทีหลัง build เสร็จ (ไม่ฝากไฟล์ค้างไว้ใน repo ของ app)
// NOTE: ห้ามตั้ง NODE_ENV=production ก่อน npm install ไม่งั้น devDependencies (nuxt/vite) จะไม่ถูกติดตั้ง
// ใช้ npm install (ไม่ใช่ ci) เพื่อให้ resolve native binding ของ platform ปัจจุบัน (เช่น oxc-parser musl)
// .env ของ deploy มาเป็น build secret (--secret id=dotenv) — ไม่อยู่ใน context / layer ของ image
const nodeImage = (tag) => (/alpine/.test(tag) ? `node:${tag}` : `node:${tag}-alpine`);
const buildDockerfile = (nodeTag) => `# syntax=docker/dockerfile:1
FROM ${nodeImage(nodeTag)} AS build

ENV TZ=Asia/Bangkok
WORKDIR /app

COPY . .
RUN --mount=type=cache,target=/root/.npm npm install --no-audit --no-fund
RUN --mount=type=secret,id=dotenv,target=/app/.env,required=false npm run build
`;

const BUILD_DOCKERIGNORE = `node_modules
.output
.nuxt
.git
.env
.env.*
.deploy*
deploy
*.tar.gz
`;

module.exports = {
  removeFolder: (f) =>
    new Promise((resolve) => {
      rimraf(f, function () {
        resolve(true);
      });
    }),

  runCommand: (cmd) =>
    new Promise((resolve, reject) => {
      console.log("start-command - ", cmd);
      const child = spawn(cmd, {
        shell: "/bin/bash",
        stdio: ["inherit", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => {
        const s = d.toString();
        out += s;
        process.stdout.write(s);
      });
      child.stderr.on("data", (d) => {
        const s = d.toString();
        out += s;
        process.stderr.write(s);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          return reject(new Error(`Command failed with exit code ${code}: ${cmd}`));
        }
        resolve(out);
      });
    }),

  waiting: (time) =>
    new Promise((resolve) => {
      setTimeout(() => resolve(true), time);
    }),

  // build Nuxt ฝั่ง client ผ่าน docker แล้วดึง .output ออกมา zip เป็น output.tar.gz
  /**
   * ล้างของค้างใน docker ของเครื่องที่สั่ง deploy — Docker Desktop disk เต็ม (2026-10-26)
   *   image ที่ build ไว้ดึงไฟล์ออก (ตัวละหลายร้อย MB เพราะมี node_modules ตอน build) → ลบทิ้ง
   *   + image ที่ไม่มีชื่อ + build cache ที่เกิน 5GB (cache ที่เหลือยังทำให้ build รอบหน้าเร็ว)
   *   ล้มก็ไม่เป็นไร — ไม่ทำให้ deploy ล้ม
   */
  cleanupLocalDocker: async function (image) {
    const max = "5GB";
    const cmds = [
      image ? `docker rmi -f ${image}` : "",
      "docker image prune -f",
      // --max-used-space = docker รุ่นใหม่ · --keep-storage = รุ่นเก่า
      `docker builder prune -f --max-used-space ${max} || docker builder prune -f --keep-storage ${max}`,
    ].filter(Boolean);
    for (const cmd of cmds) {
      await new Promise((resolve) =>
        require("child_process").exec(cmd, { maxBuffer: 1024 * 1024 * 50 }, () => resolve())
      );
    }
    console.log("clean local docker SUCCESS");
  },

  /**
   * "docker_build": { "dockerfile": "Dockerfile.deploy", "platform": "linux/amd64" }   (true = ค่าเหล่านี้) — แบบเดียวกับ nuxtx-deploy-smart
   *   Dockerfile ต้องมี stage `output` ที่วาง /.output · .env ข้าง config.json ส่งเป็น build secret (id=dotenv)
   *   ผลออกเป็นไฟล์ (--output) ไม่มี image ค้าง · ไม่สร้าง / ไม่แตะไฟล์ใดที่ root ของ app
   *   --no-cache: cache ของ docker ไม่นับเนื้อหา secret — .env เปลี่ยน (prod ต่อจาก dev) จะได้ผล build เก่าที่ฝังค่าอื่น
   */
  dockerBuild: async function (config, cwd_process) {
    const opt = typeof config.docker_build === "object" ? config.docker_build : {};
    const dockerfile = opt.dockerfile || "Dockerfile.deploy";
    const platform = opt.platform || config.platform || "linux/amd64";
    const out = `${cwd_process}/deploy`;
    const env_file = `${cwd_process}/.env`;
    const secret = fs.existsSync(env_file) ? `--secret id=dotenv,src="${env_file}"` : "";
    await this.removeFolder(out);
    await this.runCommand(
      `cd .. && DOCKER_BUILDKIT=1 docker build --no-cache --platform ${platform} -f ${dockerfile} ${secret} --target output --output type=local,dest="${out}" .`
    );
    if (!fs.existsSync(`${out}/.output/server/index.mjs`)) {
      throw new Error(`docker build ไม่ได้ .output/server/index.mjs (${out})`);
    }
    await this.runCommand(`cd "${out}" && tar --no-xattrs --no-mac-metadata -czf "${cwd_process}/output.tar.gz" .output`);
  },

  build: async function (deployJsonName = "config.json") {
    let cwd_process = process.cwd();
    // app อยู่ระดับ .. (ตาม packageJsonPath ../package.json)
    const appDir = path.resolve(cwd_process, "..");
    const dfPath = path.join(appDir, "Dockerfile");
    const diPath = path.join(appDir, ".dockerignore");
    // .env: ตอน build ให้ใช้ของจาก deploy folder (cwd_process) ไม่ใช่ .env ฝั่ง dev ที่ root ของ app
    const deployEnvPath = path.join(cwd_process, ".env");
    const appEnvPath = path.join(appDir, ".env");
    const appEnvBakPath = path.join(appDir, ".env.deploy-bak");
    let createdDf = false;
    let createdDi = false;
    let swappedEnv = false;
    let build_image = null;
    try {
      let config = require(path.resolve(cwd_process, deployJsonName));
      // "docker_build": build ด้วย Dockerfile ที่โปรเจกต์มีเอง (ไม่ใส่ = แบบเดิมด้านล่าง)
      if (config.docker_build) {
        await this.dockerBuild(config, cwd_process);
        console.log("building SUCCESS");
        return true;
      }
      build_image = `${config.appBuild}:latest`;
      // Dockerfile ที่รับ .env เป็น secret (id=dotenv) → ไม่ต้องเอา .env ไปวางที่ root ของ app
      //   Dockerfile แบบเดิม (COPY . . แล้วอ่าน .env) → ทับ .env ของ dev ชั่วคราวเหมือนเดิม
      const appDockerfile = fs.existsSync(dfPath) ? fs.readFileSync(dfPath, "utf8") : buildDockerfile("22");
      const useSecret = /id=dotenv/.test(appDockerfile);
      // ก่อน build เอา .env จาก deploy folder ไปทับที่ root ของ app ชั่วคราว
      // (สำรอง .env เดิมของ dev ไว้ แล้ว restore คืนใน finally)
      if (!useSecret && fs.existsSync(deployEnvPath)) {
        if (fs.existsSync(appEnvPath)) fs.moveSync(appEnvPath, appEnvBakPath, { overwrite: true });
        fs.copySync(deployEnvPath, appEnvPath);
        swappedEnv = true;
        console.log("build with .env from deploy folder");
      }
      // สร้าง Dockerfile/.dockerignore อัตโนมัติที่ root ของ app (ลบทิ้งใน finally)
      // ถ้า app มีไฟล์เดิมอยู่แล้ว จะไม่เขียนทับ/ไม่ลบ ของผู้ใช้
      if (!fs.existsSync(dfPath)) {
        const nodeTag = resolveNodeVersion(appDir, config, cwd_process);
        console.log(`build with Node image: ${nodeImage(nodeTag)}`);
        fs.writeFileSync(dfPath, buildDockerfile(nodeTag));
        createdDf = true;
      }
      if (!fs.existsSync(diPath)) {
        fs.writeFileSync(diPath, BUILD_DOCKERIGNORE);
        createdDi = true;
      }
      // platform = cpu ของ server (Mac Apple Silicon build arm64 เองถ้าไม่ระบุ — module ที่มี binary จะรันบน x86_64 ไม่ได้)
      const platform = config.platform || "linux/amd64";
      const secret = useSecret && fs.existsSync(deployEnvPath) ? `--secret id=dotenv,src="${deployEnvPath}"` : "";
      // --no-cache เมื่อใช้ secret: cache ของ docker ไม่นับเนื้อหา secret — .env เปลี่ยนแล้วจะได้ผล build เก่า
      //   (cache ของ npm ยังใช้ต่อผ่าน --mount=type=cache)
      const noCache = useSecret ? "--no-cache" : "";
      await this.runCommand(
        `cd .. && DOCKER_BUILDKIT=1 docker build ${noCache} --platform ${platform} ${secret} -t ${config.appBuild}:latest .`
      );
      await this.runCommand(
        `cd .. && rm -rf ${cwd_process}/deploy && mkdir -p ${cwd_process}/deploy && ` +
          `CONTAINER_ID=$(docker create ${config.appBuild}:latest) && ` +
          `docker cp $CONTAINER_ID:/app/.output ${cwd_process}/deploy/.output && ` +
          `docker rm $CONTAINER_ID`
      );
      if (!fs.existsSync(`${cwd_process}/deploy/.output`)) {
        console.log("---------------- NO .output folder ----------------");
        return false;
      }
      await this.runCommand(`cd ${cwd_process}/deploy && tar --no-xattrs --no-mac-metadata -czf ${cwd_process}/output.tar.gz .output`);
      console.log("building SUCCESS");
      return true;
    } catch (err) {
      console.log(err);
      return false;
    } finally {
      await this.cleanupLocalDocker(build_image);
      // ลบ Dockerfile/.dockerignore ที่ tool สร้างเอง (ไม่แตะไฟล์เดิมของผู้ใช้)
      if (createdDf && fs.existsSync(dfPath)) fs.removeSync(dfPath);
      if (createdDi && fs.existsSync(diPath)) fs.removeSync(diPath);
      // restore .env ของ dev คืน (ถ้ามีการ swap)
      if (swappedEnv) {
        if (fs.existsSync(appEnvBakPath)) {
          fs.moveSync(appEnvBakPath, appEnvPath, { overwrite: true });
        } else {
          // เดิม app ไม่มี .env -> ลบของที่ก๊อปมาทับออก
          if (fs.existsSync(appEnvPath)) fs.removeSync(appEnvPath);
        }
      }
    }
  },

  remove: async function () {
    let cwd_process = process.cwd();
    if (fs.existsSync(`${cwd_process}/output.tar.gz`)) {
      await this.removeFolder(`${cwd_process}/output.tar.gz`);
    }
    if (fs.existsSync(`${cwd_process}/deploy`)) {
      await this.removeFolder(`${cwd_process}/deploy`);
    }
    console.log("clear local artifact SUCCESS");
  },
};
