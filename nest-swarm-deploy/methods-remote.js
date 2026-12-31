const { NodeSSH } = require("node-ssh");
const path = require("path");
const fs = require("fs-extra");

// artifact ที่ deploy tool นี้จัดการ (nest = dist)
const ARTIFACT = "dist";
const ARTIFACT_TAR = "dist.tar.gz";
const COPY_TARGET = "/usr/src/app/dist";
const DEFAULT_PORT_APP = "9999";

// knex subcommand ที่ tool นี้ยอมให้รัน — ★ ห้าม migration rollback/down เด็ดขาด (schema เดินหน้าอย่างเดียว)
// migrate:latest เรียกเฉพาะ up() ของไฟล์ที่ค้าง ไม่มีทางเรียก down()
// ถ้า migration พัง ให้แก้ด้วย migration ใหม่ (forward fix) หรือ restore จาก db-predeploy backup แทน
const KNEX_ALLOWED = Object.freeze(["migrate:list", "migrate:latest"]);

module.exports = {
  config: (deployJsonName = "config.json") => {
    let cwd_process = process.cwd();
    return require(path.resolve(cwd_process, deployJsonName));
  },

  waiting: (time) =>
    new Promise((resolve) => {
      setTimeout(() => resolve(true), time);
    }),

  connect: async (_config) => {
    console.log("Start Connect to server");
    let session_ssh = new NodeSSH();
    let config = {
      host: _config.server.host,
      username: _config.server.username,
      tryKeyboard: true,
    };
    if (_config.server.password) config.password = _config.server.password;
    if (_config.server.pem) config.privateKey = _config.server.pem;
    // ไม่ระบุ pem / password -> ใช้ key ที่ปลดล็อกไว้ใน ssh-agent (key ที่มี passphrase)
    else if (!_config.server.password && process.env.SSH_AUTH_SOCK) config.agent = process.env.SSH_AUTH_SOCK;
    try {
      await session_ssh.connect(config);
      return session_ssh;
    } catch (err) {
      console.log("Connect to Server Error ", err);
    }
  },

  // รันคำสั่งแล้วตัดสินผลจาก exit code (ไม่เดาจาก stderr — docker/npm log ลง stderr เป็นปกติ)
  runRaw: async (cmd, ssh, method) => {
    try {
      console.log("cmd", cmd);
      let result = await ssh.execCommand(cmd);
      if (result.stdout) console.log("stdout : " + method, result.stdout);
      if (result.stderr) console.log("stderr : " + method, result.stderr);
      return { code: result.code, stdout: result.stdout || "", stderr: result.stderr || "" };
    } catch (error) {
      console.log(error);
      return { code: 1, stdout: "", stderr: String(error) };
    }
  },

  // exec แบบเงียบ (ไม่ dump output ดิบ) — ใช้กับ spinner / polling ที่ไม่อยากให้ log รก
  execQuiet: async function (cmd, ssh) {
    try {
      const r = await ssh.execCommand(cmd);
      return { code: r.code, stdout: r.stdout || "", stderr: r.stderr || "" };
    } catch (e) {
      return { code: 1, stdout: "", stderr: String(e) };
    }
  },

  // รันคำสั่งที่รอนานพร้อม loading spinner บรรทัดเดียว (เช่น deploy --detach=false)
  // โชว์ "⠙ label... Ns" หมุนๆ ระหว่างรอ แล้วสรุปเป็น "✓/✗ label (Ns)" บรรทัดเดียว
  // ถ้าไม่ใช่ TTY (เช่น log ลงไฟล์) จะ fallback เป็น log ธรรมดา
  runSpin: async function (cmd, ssh, label) {
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    const tty = process.stdout.isTTY;
    const start = Date.now();
    let i = 0;
    let timer = null;
    if (tty) {
      timer = setInterval(() => {
        const s = Math.floor((Date.now() - start) / 1000);
        process.stdout.write(`\r\x1b[K${frames[i++ % frames.length]} ${label}... ${s}s`);
      }, 120);
    } else {
      console.log(`${label}...`);
    }
    const res = await this.execQuiet(cmd, ssh);
    if (timer) clearInterval(timer);
    const secs = Math.floor((Date.now() - start) / 1000);
    const ok = res.code === 0;
    const summary = `${ok ? "✓" : "✗"} ${label} (${secs}s)`;
    if (tty) process.stdout.write(`\r\x1b[K${summary}\n`);
    else console.log(summary);
    if (!ok && res.stderr) console.log(res.stderr);
    return res;
  },

  serviceName: function (_config) {
    return _config.serviceName || _config.appName;
  },

  // image ที่ swarm ตั้งไว้ใน service spec = ตัวที่เพิ่ง deploy (`docker service update --image` เขียน spec ทันที แม้ --detach)
  // ตัด digest `@sha256:...` ทิ้ง เพื่อเทียบกับ `docker ps` Image (ซึ่งใช้ --no-resolve-image => เป็น tag ล้วน)
  // ใช้ชี้ขาดว่า task/container ที่รันอยู่เป็น image ใหม่จริงหรือยัง (กันเชื่อแค่จำนวน replica ของ task เก่า)
  desiredImage: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    const r = await this.execQuiet(
      `${sudo} docker service inspect ${service} --format "{{.Spec.TaskTemplate.ContainerSpec.Image}}"`,
      ssh
    );
    if (r.code !== 0) return "";
    return (r.stdout || "").trim().split("@")[0];
  },

  checkHost: async function (ssh) {
    console.log("Start check server (docker)");
    const r = await this.runRaw(`command -v docker`, ssh, "check docker");
    if (r.code !== 0 || !r.stdout.trim()) {
      console.log("Error: docker not found on server");
      return false;
    }
    return true;
  },

  // เปิด Swarm mode ให้อัตโนมัติถ้ายังไม่เปิด
  ensureSwarm: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const state = await this.runRaw(
      `${sudo} docker info --format "{{.Swarm.LocalNodeState}}"`,
      ssh,
      "check swarm state"
    );
    if (state.code === 0 && state.stdout.trim() === "active") {
      console.log("Swarm already active");
      return true;
    }
    console.log("Swarm not active -> docker swarm init");
    let initCmd = `${sudo} docker swarm init`;
    if (_config.advertiseAddr) initCmd += ` --advertise-addr ${_config.advertiseAddr}`;
    const r = await this.runRaw(initCmd, ssh, "swarm init");
    if (r.code !== 0 && !/already part of a swarm/i.test(r.stderr)) {
      console.log("Swarm init FAIL. ถ้าเครื่องมีหลาย IP ให้ตั้ง advertiseAddr ใน config.json");
      return false;
    }
    return true;
  },

  // สร้าง overlay network (attachable) ถ้ายังไม่มี และกันกรณีไปชนกับ bridge เดิม
  // (swarm service ต่อ bridge ไม่ได้ -> ต้องเป็น overlay เท่านั้น)
  ensureNetwork: async function (_config, ssh) {
    if (!_config.network) return true;
    const sudo = _config.server.sudo || "";
    const insp = await this.runRaw(
      `${sudo} docker network inspect ${_config.network} --format "{{.Driver}}"`,
      ssh,
      "inspect network"
    );
    if (insp.code === 0) {
      const driver = insp.stdout.trim();
      if (driver !== "overlay") {
        console.log(
          `ERROR: network '${_config.network}' เป็น driver '${driver}' ไม่ใช่ overlay — swarm service ใช้ไม่ได้.\n` +
            `       เปลี่ยน config.network เป็นชื่อ overlay ใหม่ (เช่น shared-overlay) แล้ว connect container เดิมเข้ามาแทน`
        );
        return false;
      }
      console.log("Network overlay พร้อม:", _config.network);
      return true;
    }
    // ยังไม่มี -> สร้าง overlay attachable
    const r = await this.runRaw(
      `${sudo} docker network create --driver overlay --attachable ${_config.network}`,
      ssh,
      "create overlay network"
    );
    if (r.code === 0) {
      console.log("Created overlay network:", _config.network);
      return true;
    }
    return /already exists/i.test(r.stderr);
  },

  // ต่อ container เดิม (nats/redis/postgres ฯลฯ) ที่อยู่ bridge เข้า overlay แบบ idempotent
  // ทำ live ไม่ต้อง restart container -> swarm service คุยผ่าน overlay DNS ได้ด้วยชื่อ container
  attachContainers: async function (_config, ssh) {
    const list = _config.attach_containers;
    if (!Array.isArray(list) || list.length === 0) return true;
    if (!_config.network) {
      console.log("attach_containers ตั้งไว้แต่ไม่มี network -> ข้าม");
      return true;
    }
    const sudo = _config.server.sudo || "";
    const validName = /^[A-Za-z0-9_.-]+$/;
    for (const name of list) {
      if (!validName.test(String(name))) {
        console.log(`WARN: ชื่อ container ไม่ถูกต้อง '${name}' -> ข้าม`);
        continue;
      }
      const ex = await this.runRaw(
        `${sudo} docker ps -a --filter "name=^${name}$" --format "{{.Names}}"`,
        ssh,
        "check container " + name
      );
      if (ex.code !== 0 || ex.stdout.trim() !== name) {
        console.log(`WARN: ไม่พบ container '${name}' -> ข้าม (app อาจ connect ไม่ได้)`);
        continue;
      }
      const r = await this.runRaw(
        `${sudo} docker network connect ${_config.network} ${name}`,
        ssh,
        "connect " + name
      );
      if (r.code === 0) {
        console.log(`connected ${name} -> ${_config.network}`);
      } else if (/already exists|already connected|endpoint with name/i.test(r.stderr)) {
        console.log(`${name} อยู่บน ${_config.network} แล้ว`);
      } else {
        console.log(`WARN: connect ${name} ไม่สำเร็จ: ${r.stderr}`);
      }
    }
    return true;
  },

  initHost: async function (_config, ssh) {
    console.log("Start prepare app folder");
    await this.runRaw(
      `cd ${_config.server.deploymentDir} && mkdir -p ${_config.appName}`,
      ssh,
      "create app folder"
    );
    const r = await this.runRaw(
      `cd ${_config.server.deploymentDir} && [ -d "${_config.appName}" ] && echo "yes" || echo "noop"`,
      ssh,
      "check app folder"
    );
    if (r.code !== 0 || /noop/.test(r.stdout)) {
      console.log("App folder not exists");
      return false;
    }
    return true;
  },

  // ส่ง artifact + .env ขึ้น server
  upToServer: async function (_config, ssh) {
    console.log(`Start upload ${ARTIFACT_TAR} / .env`);
    try {
      let cwd_process = process.cwd();
      await ssh.putFile(
        `${cwd_process}/${ARTIFACT_TAR}`,
        `${_config.server.deploymentDir}/${_config.appName}/${ARTIFACT_TAR}`
      );
      if (_config.useEnv === true) {
        await ssh.putFile(
          `${cwd_process}/.env`,
          `${_config.server.deploymentDir}/${_config.appName}/.env`
        );
      }
      console.log("Upload Success");
    } catch (err) {
      console.log("Upload Fail", err);
      return false;
    }
    return true;
  },

  // แตก artifact -> ได้โฟลเดอร์ dist (build context ของ release image)
  upzip: async function (_config, ssh) {
    console.log(`Start unzip ${ARTIFACT}`);
    const appDir = `${_config.server.deploymentDir}/${_config.appName}`;
    let r = await this.runRaw(
      `cd ${appDir} && rm -rf ${ARTIFACT} _extract && mkdir -p _extract && tar -xf ${ARTIFACT_TAR} -C _extract`,
      ssh,
      "extract artifact"
    );
    if (r.code !== 0) return false;

    // ยก artifact เป็น ${ARTIFACT}/ โดย "เก็บทุกอย่างไว้ครบ" — templates, libs, assets, โฟลเดอร์อื่นๆ ไม่ทิ้ง/ไม่ flatten
    // tar ถูกห่อด้วยโฟลเดอร์เดียวเสมอ: multiapp = ${appBuild}/ , single = dist/
    // -> ยกเนื้อในโฟลเดอร์นั้น "ทั้งก้อน" ขึ้นมาเป็น ${ARTIFACT}/ (โครงสร้างภายในคงเดิม -> relative path ของ templates/libs ไม่พัง)
    // ส่วน main.js จะอยู่ตรงไหน (แบนหรือซ้อน apps/<app>/) เดี๋ยว deployService หา path จริงไปตั้ง CMD เอง
    r = await this.runRaw(
      `cd ${appDir} && TOP=$(ls -1 _extract); ` +
        `if [ "$(echo "$TOP" | wc -l)" -eq 1 ] && [ -d "_extract/$TOP" ]; then mv "_extract/$TOP" ${ARTIFACT}; else mv _extract ${ARTIFACT}; fi; ` +
        `rm -rf _extract`,
      ssh,
      "normalize artifact folder"
    );
    if (r.code !== 0) return false;

    // ยืนยันว่ามี main.js อยู่ใน ${ARTIFACT} (ที่ใดที่หนึ่ง) — ถ้าไม่มี fail ตั้งแต่ตอน deploy กัน crash loop บน swarm
    const check = await this.runRaw(
      `cd ${appDir} && [ -n "$(find ${ARTIFACT} -type f -name main.js -not -path '*/node_modules/*' | head -1)" ] && echo yes || echo noop`,
      ssh,
      "verify main.js exists"
    );
    if (!/yes/.test(check.stdout)) {
      console.log(`ERROR: ไม่พบ main.js ใน ${ARTIFACT} — ตรวจ artifact/appBuild`);
      return false;
    }
    return true;
  },

  // เขียน Dockerfile.release บน server (ตามค่า useEnv) แล้ว build release image บางๆ
  // จากนั้น create (ครั้งแรก) หรือ update (rolling zero-downtime)
  deployService: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    const appDir = `${_config.server.deploymentDir}/${_config.appName}`;

    let _version_ = fs.readFileSync("image-base-version", "utf8").toString().trim();
    const baseImage = `${_config.basename}:${_version_}`;
    // release tag = <md5 ของ package.json>-<timestamp>
    //  - ส่วน md5 (_version_) ผูก release กับ base image version เดียวกัน (ตามหลักของ deploy ตัวเดิม)
    //  - ส่วน timestamp ทำให้ tag ไม่ซ้ำทุกครั้งที่ deploy แม้ package.json ไม่เปลี่ยน
    //    -> docker service update --image เห็น reference เปลี่ยนทุกครั้ง => rollout โค้ดใหม่จริง (กันกรณี code-only change แล้วไม่ update)
    const buildId = new Date().getTime();
    const releaseImage = `${_config.appName}:${_version_}-${buildId}`;

    // หา path จริงของ main.js ใน ${ARTIFACT} (multiapp อาจซ้อน เช่น apps/<app>/main.js)
    // -> เอาไปตั้ง CMD ให้ตรง โดย "ไม่ย้ายไฟล์" -> templates/libs ที่อ้างแบบ relative ไม่พัง
    const mainRes = await this.runRaw(
      `cd ${appDir}/${ARTIFACT} && find . -type f -name main.js -not -path '*/node_modules/*' | awk '{print length, $0}' | sort -n | head -1 | cut -d' ' -f2- | sed 's#^\\./##'`,
      ssh,
      "find main.js path"
    );
    const mainRel = (mainRes.stdout || "").trim() || "main.js";
    console.log("entry =", `${ARTIFACT}/${mainRel}`);

    // 1) สร้าง Dockerfile.release (literal ${BASE} -> ใช้ --build-arg ตอน build)
    let dfLines = ["ARG BASE", "FROM ${BASE}", `COPY ${ARTIFACT} ${COPY_TARGET}`];
    if (_config.useEnv === true) {
      dfLines.push("COPY .env /usr/src/app/.env");
      dfLines.push("COPY .env /usr/src/app/dist/.env");
    }
    // override CMD ของ base image -> รัน main.js ตาม path จริง (รองรับทั้งแบน dist/main.js และซ้อน dist/apps/<app>/main.js)
    dfLines.push(`CMD ["node", "${ARTIFACT}/${mainRel}"]`);
    const df = dfLines.join("\n");
    let r = await this.runRaw(
      `cd ${appDir} && cat > Dockerfile.release <<'DOCKEREOF'\n${df}\nDOCKEREOF\n`,
      ssh,
      "write Dockerfile.release"
    );
    if (r.code !== 0) return false;

    // .dockerignore กัน artifact ไม่จำเป็นเข้า build context
    await this.runRaw(
      `cd ${appDir} && printf '${ARTIFACT_TAR}\\nDockerfile.release\\n.dockerignore\\n' > .dockerignore`,
      ssh,
      "write .dockerignore"
    );

    // 2) build release image บางๆ (reuse base layer, เพิ่มแค่ artifact)
    r = await this.runRaw(
      `cd ${appDir} && ${sudo} DOCKER_BUILDKIT=1 docker build --build-arg BASE=${baseImage} -f Dockerfile.release -t ${releaseImage} .`,
      ssh,
      "build release image"
    );
    if (r.code !== 0) {
      console.log("Build release image FAIL");
      return false;
    }

    // 3) create หรือ update service
    const exists = await this.serviceExists(_config, ssh);
    if (!exists) {
      r = await this.runSpin(
        this.buildServiceCreateCmd(_config, releaseImage),
        ssh,
        "กำลังสร้าง service (zero-downtime)"
      );
      if (r.code !== 0) {
        console.log("service create FAIL");
        return false;
      }
      console.log("Service created:", service);
    } else {
      // --update-order start-first + HEALTHCHECK -> rolling zero-downtime
      // sync health flags ทุกครั้ง เผื่อ service ถูกสร้างไว้ก่อนมี override (หรือ config เปลี่ยน)
      // sync log flags ด้วยเหตุผลเดียวกัน — service ที่สร้างไว้ก่อนจะได้เพดาน log ตอน deploy รอบถัดไป
      r = await this.runSpin(
        `${sudo} docker service update --image ${releaseImage} --no-resolve-image --quiet --replicas ${
          _config.replicas || 1
        } ${this.healthFlags(_config).join(" ")} ${this.logFlags(
          _config
        ).join(" ")} --update-order start-first --update-failure-action rollback --update-monitor ${
          _config.update_monitor || "10s"
        } --update-delay ${_config.update_delay || "5s"} --detach=true ${service}`,
        ssh,
        "กำลัง deploy แบบ rolling (zero-downtime)"
      );
      if (r.code !== 0) {
        console.log("service update FAIL");
        // เช็คว่า Swarm rollback ให้แล้วหรือยัง เพื่อรายงานสถานะที่ถูกต้อง
        const st = await this.runRaw(
          `${sudo} docker service inspect ${service} --format "{{.UpdateStatus.State}}"`,
          ssh,
          "update status"
        );
        console.log("UpdateStatus.State =", st.stdout.trim());
        return false;
      }
      console.log("Service updated (rolling):", service);
    }

    return true;
  },

  // HEALTHCHECK command (shell form) ที่ override ของ image — ตาม health_type
  //  - "http" (default): GET http://127.0.0.1:port_app+health_path, healthy ถ้า status < health_ok_below (default 500)
  //      เหมาะกับ HTTP server/gateway (ได้ response รวม 404 = มีชีวิต)
  //  - "tcp": แค่ต่อ TCP port_app ติด = healthy — เหมาะกับ NestJS Microservice (TCP transport) ที่ไม่มี HTTP
  healthCheckCmd: function (_config) {
    const port_app = _config.port_app || DEFAULT_PORT_APP;
    if ((_config.health_type || "http") === "tcp") {
      return `node -e 'require(\"net\").connect(${port_app},\"127.0.0.1\").on(\"connect\",function(){process.exit(0)}).on(\"error\",function(){process.exit(1)})'`;
    }
    const healthPath = _config.health_path || "/health";
    const healthOkBelow = _config.health_ok_below || 500;
    return `node -e 'require(\"http\").get(\"http://127.0.0.1:${port_app}${healthPath}\",r=>process.exit(r.statusCode<${healthOkBelow}?0:1)).on(\"error\",()=>process.exit(1))'`;
  },

  // flags เกี่ยวกับ HEALTHCHECK สำหรับ service create/update ตาม health_type
  //  - "none": --no-healthcheck (microservice transport Redis/NATS ที่ไม่มี port/HTTP ให้เช็ค -> พึ่ง process alive + restart)
  //  - "http"/"tcp": --health-cmd + timing
  healthFlags: function (_config) {
    if ((_config.health_type || "http") === "none") return ["--no-healthcheck"];
    return [
      `--health-cmd ${JSON.stringify(this.healthCheckCmd(_config))}`,
      `--health-start-period ${_config.health_start_period || "20s"}`,
      `--health-interval ${_config.health_interval || "5s"}`,
      `--health-timeout ${_config.health_timeout || "3s"}`,
      `--health-retries ${_config.health_retries || "5"}`,
    ];
  },

  // flags จำกัดขนาด docker log — ★ ไม่ทำอะไรเลยถ้าไม่ตั้ง log_max_size ใน config
  //
  // ปัญหาที่แก้: swarm ไม่มี default ให้ ถ้า daemon ก็ไม่ได้ตั้ง `log-opts` ไว้
  // container จะเขียน json-file โตไม่มีเพดานจนกว่าจะถูกลบทิ้ง ที่ผ่านมารอดเพราะ
  // deploy บ่อย (แต่ละ deploy = container ใหม่ log เริ่มนับศูนย์) ซึ่งไม่ใช่การป้องกัน
  // — service ที่ปล่อยไว้นานหรือเปิด LOG_LEVEL กว้างจะกินดิสก์จนเต็ม
  //
  // ★ ทำไม default ต้องเป็น "ไม่ยุ่ง" ไม่ใช่ใส่ค่าให้เลย:
  //   LogConfig ระดับ service **ทับ** ค่า default ของ daemon เสมอ (ไม่ได้ merge)
  //   prod ตั้ง /etc/docker/daemon.json ไว้ที่ 10m × 1 ตั้งแต่ 2026-08-08 เป็นนโยบาย
  //   ทั้งเครื่อง (~150MB) — ถ้า tool ยัดค่าของตัวเองทุก deploy = ทับนโยบายนั้นเงียบ ๆ
  //   ดู goalcommerce-erp-project/deploy-pro/loki/README.md หัวข้อ "log rotation ของ docker"
  //
  // เครื่องที่ไม่มี daemon.json (เช่น UAT) ให้ opt-in ใน .deploy-swarm-*/config.json:
  //   "log_max_size": "50m", "log_max_file": "3"   (log_driver ปรับได้ default json-file)
  logFlags: function (_config) {
    if (!_config.log_max_size) return [];
    return [
      `--log-driver ${_config.log_driver || "json-file"}`,
      `--log-opt max-size=${_config.log_max_size}`,
      `--log-opt max-file=${_config.log_max_file || "3"}`,
    ];
  },

  buildServiceCreateCmd: function (_config, image) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    const port_publish = _config.port_publish;
    const port_app = _config.port_app || DEFAULT_PORT_APP;
    const replicas = _config.replicas || 1;
    const healthPath = _config.health_path || "/health";

    let parts = [
      `${sudo} docker service create`,
      `--name ${service}`,
      // image ถูก build บน node ตรงๆ ไม่ได้ push ขึ้น registry -> ไม่ต้องให้ swarm ไปถาม registry หา digest
      // (กัน warning "could not be accessed on a registry to record its digest")
      `--no-resolve-image`,
      // ปิด progress bar ที่ spam เป็นร้อยบรรทัดเมื่อรันผ่าน SSH (ไม่มี TTY)
      `--quiet`,
      // create แบบ detached -> ไม่ block ตอน create (กันค้างยาวเมื่อ task crash loop)
      // ปล่อยให้ waitConverge (timeout ~120s) เป็นตัวรอ + รายงานสถานะแทน
      `--detach=true`,
      `--replicas ${replicas}`,
      // ★ หัวใจ zero-downtime: ขึ้นตัวใหม่ให้ healthy ก่อน แล้วค่อยปิดเก่า + auto rollback
      `--update-order start-first`,
      `--update-failure-action rollback`,
      // ปรับเวลา rolling ได้ผ่าน config — default monitor 10s (ลดจาก 30s ให้ deploy ไวขึ้น)
      // update-monitor = ช่วงเฝ้าดูตัวใหม่ให้นิ่งก่อนประกาศสำเร็จ (สั้นลง = เร็วขึ้น แต่ช่วง auto-rollback แคบลง)
      `--update-delay ${_config.update_delay || "5s"}`,
      `--update-monitor ${_config.update_monitor || "10s"}`,
      `--rollback-order start-first`,
      `--restart-condition any`,
      // เพดานขนาด docker log — ว่างเปล่าถ้าไม่ได้ตั้ง log_max_size (ดู logFlags)
      ...this.logFlags(_config),
      // sync health port/path ของ HEALTHCHECK ใน image ให้ตรง config (ไม่ผูกกับค่า hardcode)
      `--env HEALTH_PORT=${port_app}`,
      `--env HEALTH_PATH=${healthPath}`,
      // HEALTHCHECK ตาม health_type (http/tcp/none) — microservice ที่ไม่มี HTTP ใช้ tcp หรือ none
      ...this.healthFlags(_config),
    ];
    // publish เฉพาะตอนต้องเปิด port ออก host — service ภายใน (backend) ไม่ต้อง publish
    // (service อื่นบน overlay เดียวกันเรียกผ่าน DNS ด้วยชื่อ service:port_app ได้เลย)
    if (port_publish) parts.push(`--publish published=${port_publish},target=${port_app}`);
    if (_config.network) parts.push(`--network ${_config.network}`);
    if (_config.user) parts.push(`--user ${_config.user}`);
    if (_config.volume) parts.push(_config.volume); // ใส่รูปแบบ --mount type=bind,source=...,target=...
    if (_config.command) parts.push(_config.command);
    parts.push(image);
    return parts.join(" ");
  },

  serviceExists: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    // ใช้ inspect เพื่อความชัดเจน: exit 0 = มี, ไม่ใช่การ filter แบบ prefix
    const r = await this.runRaw(
      `${sudo} docker service inspect ${service} --format "{{.Spec.Name}}"`,
      ssh,
      "service inspect"
    );
    return r.code === 0 && r.stdout.trim() === service;
  },

  // เช็คว่า rolling update converge แล้ว (running = replicas) และไม่ค้าง
  // โชว์ loading spinner บรรทัดเดียวพร้อมสถานะ replicas ระหว่างรอ
  waitConverge: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    const replicas = String(_config.replicas || 1);
    // image ที่เพิ่ง deploy — ใช้ยืนยันว่า container ที่รันเป็นตัวใหม่ ไม่ใช่ task เก่าที่ยังโชว์ N/N อยู่
    const wantImage = await this.desiredImage(_config, ssh);
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    const tty = process.stdout.isTTY;
    const start = Date.now();
    let fi = 0;
    let converged = false;
    let lastOut = "";
    for (let i = 0; i < 40 && !converged; i++) {
      // 1) จำนวน replica ครบ N/N
      // docker service ls filter name= เป็น substring (ไม่ใช่ regex) -> ห้ามใส่ ^...$
      // ดึงทั้ง Name+Replicas แล้ว match ชื่อให้ตรงเป๊ะเองกัน prefix ชน
      const r = await this.execQuiet(
        `${sudo} docker service ls --filter "name=${service}" --format "{{.Name}} {{.Replicas}}"`,
        ssh
      );
      let out = "";
      if (r.code === 0) {
        const line = r.stdout
          .split("\n")
          .map((s) => s.trim())
          .find((s) => s.startsWith(service + " "));
        if (line) out = line.slice(service.length).trim();
      }
      lastOut = out;

      // 2) rolling update จบจริง — UpdateStatus.State ต้องเป็น completed
      //    (ว่าง = service เพิ่ง create ครั้งแรก ยังไม่เคย update -> ถือว่าผ่าน)
      //    กัน race หลัก: `docker service update --detach=true` return ทันทีก่อน swarm สับ task ใหม่
      //    ช่วงนั้น replicas ยังโชว์ N/N ของ "task เก่า" -> ถ้าเชื่อแค่ replicas จะ converge หลอกทันที
      const su = await this.execQuiet(
        `${sudo} docker service inspect ${service} --format "{{.UpdateStatus.State}}"`,
        ssh
      );
      const state = su.code === 0 ? (su.stdout || "").trim() : "";
      // rollback/paused = deploy ล้มเหลว -> เลิกรอทันที (ปล่อยให้ caller รายงาน + ตรวจ status/logs)
      if (state === "rollback_started" || state === "rollback_completed" || state === "paused") {
        lastOut = `${out} (update ${state})`;
        break;
      }
      const updateDone = state === "" || state === "completed";

      // 3) container ที่รันอยู่เป็น image ใหม่จริง และไม่มี image เก่าค้าง
      //    (start-first อาจมี old+new รันพร้อมกันชั่วคราว -> ต้องรอ old หายก่อน)
      let imageReady = true;
      if (wantImage) {
        const ps = await this.execQuiet(
          `${sudo} docker ps --filter "label=com.docker.swarm.service.name=${service}" --format "{{.Image}}"`,
          ssh
        );
        const imgs =
          ps.code === 0
            ? (ps.stdout || "")
                .split("\n")
                .map((s) => s.trim().split("@")[0])
                .filter(Boolean)
            : [];
        imageReady = imgs.length > 0 && imgs.every((im) => im === wantImage);
      }

      if (new RegExp(`^${replicas}/${replicas}$`).test(out) && updateDone && imageReady) {
        converged = true;
        break;
      }
      // หมุน spinner ~3 วิ ก่อน poll รอบถัดไป
      for (let t = 0; t < 25; t++) {
        if (tty) {
          const s = Math.floor((Date.now() - start) / 1000);
          process.stdout.write(
            `\r\x1b[K${frames[fi++ % frames.length]} กำลังตรวจสอบ service converge... ${out || "?"} (${s}s)`
          );
        }
        await this.waiting(120);
      }
      if (!tty) console.log("waiting converge...", out);
    }
    const secs = Math.floor((Date.now() - start) / 1000);
    if (tty) {
      // ตอนล้มเหลวต้องโชว์ lastOut ด้วย ไม่งั้นสาเหตุ (เช่น "1/1 (update rollback_completed)")
      // หายไปหมด แล้วต้องไปไล่ docker service inspect เองทุกครั้ง
      const msg = converged
        ? `✓ Service converged: ${lastOut}`
        : `✗ deploy ไม่สำเร็จ — service ไม่ converge${lastOut ? ` [${lastOut}]` : ""}`;
      process.stdout.write(`\r\x1b[K${msg} (${secs}s)\n`);
    } else {
      console.log(
        converged
          ? `Service converged: ${lastOut}`
          : `DEPLOY FAILED: service ไม่ converge${lastOut ? ` [${lastOut}]` : ""}`
      );
    }
    return converged;
  },

  // ลบ release image เก่า เก็บไว้ 2 ตัวล่าสุด (ตัวปัจจุบัน + เผื่อ rollback)
  // ลด exposure ของ .env เก่าที่อยู่ใน image layer
  clean: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    // release tag = <md5>-<timestamp> (มี '-'), base image = <md5> ล้วน (ไม่มี '-')
    //  -> grep -- '-' เลือกเฉพาะ release image กัน base image โดนลบ (กรณี basename == appName ใช้ repo เดียวกัน)
    //  -> sort -t- -k2 -rn เรียงตาม timestamp ท้าย tag (ใหม่สุดก่อน) แล้วเก็บ 2 ตัวล่าสุด (ปัจจุบัน + เผื่อ rollback)
    let cmd =
      `imgs=$(docker images "${_config.appName}" --format "{{.ID}} {{.Tag}}" | grep -- '-' | sort -t- -k2 -rn | tail -n +3 | awk '{print $1}'); ` +
      `[ -n "$imgs" ] && ${sudo} docker rmi -f $imgs || echo 'nothing to prune'; ` +
      `${sudo} docker image prune --filter="dangling=true" -f`;
    return await this.runRaw(cmd, ssh, "clean old release images");
  },

  deleteFiles: async function (_config, ssh) {
    console.log(`Start cleanup uploaded artifacts (เก็บ ${ARTIFACT} ไว้สำหรับ build ครั้งหน้าได้)`);
    const appDir = `${_config.server.deploymentDir}/${_config.appName}`;
    return await this.runRaw(`rm -f ${appDir}/${ARTIFACT_TAR}`, ssh, "remove artifact tar");
  },

  // ★ ด่านเดียวที่ยิงคำสั่ง knex — ทุกการรัน knex ต้องผ่านตรงนี้ (ห้าม exec knex ตรงๆ ที่อื่น)
  // ชั้น 1: action ต้องอยู่ใน KNEX_ALLOWED
  // ชั้น 2: สแกนคำสั่งที่ประกอบเสร็จแล้วอีกรอบ — มี subcommand knex นอก allowlist ปนมา
  //         (เช่น migrate:rollback / migrate:down / migrate:up / migrate:unlock / seed:run) = ไม่ยิง
  // knex = { base, baseSafe, args } — base มี password (ใช้ exec), baseSafe redact แล้ว (ใช้ log)
  runKnex: async function (action, knex, ssh) {
    const cmd = `${knex.base} ${action} ${knex.args}`;
    const subs = cmd.match(/\b(?:migrate|seed):[A-Za-z]+/g) || [];
    if (!KNEX_ALLOWED.includes(action) || subs.some((s) => !KNEX_ALLOWED.includes(s))) {
      console.log(
        `BLOCKED: ไม่รัน knex '${action}' — tool นี้อนุญาตเฉพาะ ${KNEX_ALLOWED.join(", ")} (ห้าม migration rollback/down เด็ดขาด)`
      );
      return { code: 1, stdout: "", stderr: "blocked", blocked: true };
    }
    console.log("cmd", `${knex.baseSafe} ${action} ${knex.args}`);
    return await this.execQuiet(cmd, ssh);
  },

  // รัน `knex migrate:latest` ใน container ของ service ที่เพิ่ง deploy (เรียกหลัง converge)
  // ใช้ credential จาก config.migration (db user ที่มีสิทธิ์ ALTER/CREATE TABLE — คนละตัวกับ user ของ app)
  // host/port/schema อ่านจาก dist/.env ใน image โดย knexfile-deploy.js เอง
  // ฝั่ง build (Dockerfile ของ service-provider) เป็นคน compile migrations + แนบ knexfile-deploy.js เข้า dist
  migrate: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    const appDir = `${_config.server.deploymentDir}/${_config.appName}`;
    const mig = _config.migration || {};

    // หา knexfile-deploy.js ใน artifact — path เดียวกับใน container (COPY dist -> /usr/src/app/dist)
    const kf = await this.runRaw(
      `cd ${appDir}/${ARTIFACT} && find . -type f -name knexfile-deploy.js -not -path '*/node_modules/*' | head -1 | sed 's#^\\./##'`,
      ssh,
      "find knexfile-deploy.js"
    );
    const kfRel = (kf.stdout || "").trim();
    if (!kfRel) {
      console.log(
        "MIGRATION FAIL: ไม่พบ knexfile-deploy.js ใน artifact — ตรวจว่า Dockerfile ฝั่ง app compile migrations เข้า dist แล้ว"
      );
      return false;
    }

    // exec เข้า container ของ "image ใหม่" เท่านั้น (ตัวที่ service spec ชี้อยู่ = ตัวที่เพิ่ง deploy)
    // ห้ามใช้ head -1: ช่วง rolling (start-first) มี old+new รันพร้อมกัน -> อาจหยิบ container เก่า
    // ที่ image ไม่มีไฟล์ migration ใหม่ -> knex ขึ้น "Already up to date" ไม่รันอะไร แต่ exit 0 (หลอกว่า SUCCESS)
    const wantImage = await this.desiredImage(_config, ssh);
    const ps = await this.runRaw(
      `${sudo} docker ps --filter "label=com.docker.swarm.service.name=${service}" --format "{{.ID}} {{.Image}}"`,
      ssh,
      "list running containers"
    );
    const rows = (ps.stdout || "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((line) => {
        const sp = line.indexOf(" ");
        return sp === -1
          ? { id: line, image: "" }
          : { id: line.slice(0, sp), image: line.slice(sp + 1).trim().split("@")[0] };
      });
    // ตรง image spec ก่อน; ถ้าอ่าน spec ไม่ได้ (wantImage ว่าง) fallback เป็นตัวแรกแบบเดิม
    const match = wantImage ? rows.find((c) => c.image === wantImage) : rows[0];
    const containerId = match ? match.id : "";
    if (!containerId) {
      console.log(
        wantImage
          ? `MIGRATION FAIL: ไม่พบ container ที่รัน image ใหม่ '${wantImage}' ของ service '${service}' — service อาจยังไม่ converge, รอแล้วรัน \`migrate\` ซ้ำ`
          : `MIGRATION FAIL: ไม่พบ container ที่กำลังรันของ service '${service}'`
      );
      return false;
    }

    // shell-quote กันอักขระพิเศษ (โดยเฉพาะ password)
    const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

    // ---- 1) preview ก่อนว่า deploy รอบนี้จะรัน migration อะไรบ้าง ----------
    // migrate:latest ลงมือทันทีโดยไม่บอกว่าจะทำอะไร ถ้ามีใครเผลอ commit migration ผิดมา
    // มันจะขึ้น prod เลย — list ก่อนอย่างน้อยให้มีร่องรอยใน log ว่ารอบนั้นแตะอะไร
    // ไม่ให้ล้ม deploy ถ้าคำสั่งนี้พัง (เป็นแค่ข้อมูล ไม่ใช่ขั้นตอนบังคับ)
    const knex = {
      base:
        `${sudo} docker exec` +
        ` -e MIGRATION_DB_USER=${shq(mig.db_user)}` +
        ` -e MIGRATION_DB_PWD=${shq(mig.db_pwd)}` +
        ` ${containerId} node node_modules/knex/bin/cli.js`,
      baseSafe: `${sudo} docker exec -e MIGRATION_DB_USER=*** -e MIGRATION_DB_PWD=*** ${containerId} node node_modules/knex/bin/cli.js`,
      // quote path จาก find กันชื่อโฟลเดอร์แปลกๆ แตกเป็นหลาย argument/คำสั่ง
      args: `--knexfile ${shq(`${ARTIFACT}/${kfRel}`)} --env production`,
    };

    const rl = await this.runKnex("migrate:list", knex, ssh);
    if (rl.blocked) return false;
    if (rl.stdout) console.log("stdout : knex migrate:list", rl.stdout);
    if (rl.code !== 0) {
      console.log("MIGRATION WARN: migrate:list ไม่สำเร็จ (ข้ามไป ไม่ถือว่า deploy ล้ม)");
    }

    // ---- 2) สำรอง DB ของ service นี้ก่อน migrate (เมื่อ migration.is_db_backup = 'Y') --
    // ค่าเริ่มต้นคือ "ไม่ทำ" — โปรเจกต์ที่ไม่ได้ตั้ง key นี้จะไม่มีอะไรเปลี่ยน
    // ★ สำรองเฉพาะ DB ของ service ตัวเอง (RW_DB_NAME) ไม่ใช่ทั้งคลัสเตอร์
    //   เพราะ migration แตะแค่ DB เดียว และทำให้ไฟล์เล็กพอที่จะเก็บได้หลายชุด
    // ★ เก็บนอก deploymentDir โดยตั้งใจ — ไม่งั้นไฟล์ dump จะติดไปกับ docker build context
    // ★ ไม่ backup ถ้า deploy รอบนี้ไม่มี migration ค้างเลย (deploy แก้แค่โค้ด)
    //   ส่วนใหญ่ของ deploy เป็นแบบนี้ — ถ้า dump ทุกครั้งจะเปลือง และที่แย่กว่าคือ
    //   ไป "กินโควตา 5 ชุด" จนดัน checkpoint ของ migration จริงหลุดออกไป
    //   (deploy 100 ครั้ง/วันโดยมี migration แค่ 2 ครั้ง -> เก็บได้แค่ 5 ครั้งหลังสุดซึ่งไม่มี migration เลย)
    //   knex พิมพ์ 'No Pending Migration files Found.' เมื่อไม่มีอะไรค้าง (bin/utils/migrationsLister.js)
    //   ★ fail-safe: อ่าน output ไม่ได้ / migrate:list พัง -> ถือว่ามี แล้ว backup ไว้ก่อน
    const noPending =
      rl.code === 0 && /No Pending Migration files Found\./.test(rl.stdout || "");
    if (String(mig.is_db_backup || "N").toUpperCase() === "Y" && noPending) {
      console.log("predeploy backup: ข้าม (ไม่มี migration ค้าง — deploy รอบนี้ไม่แตะ schema)");
    } else if (String(mig.is_db_backup || "N").toUpperCase() === "Y") {
      const bkDir = `${_config.server.deploymentDir}/../db-predeploy/${_config.appName}`;
      const envFile = `${appDir}/.env`;
      // PGSSLMODE ต้องบังคับเป็น require เอง — ค่าใน .env เป็น 'no-verify' ซึ่งเป็นค่าของ
      // node-pg ไม่ใช่ libpq (pg_dump จะตายด้วย "invalid sslmode value")
      const bkCmd =
        `set -e; ENVF=${shq(envFile)}; BK=${shq(bkDir)};` +
        ` H=$(grep -m1 '^RW_DB_HOST=' "$ENVF" | cut -d= -f2-);` +
        ` P=$(grep -m1 '^RW_DB_PORT=' "$ENVF" | cut -d= -f2-);` +
        ` D=$(grep -m1 '^RW_DB_NAME=' "$ENVF" | cut -d= -f2-);` +
        ` if [ -z "$H" ] || [ -z "$D" ]; then echo "อ่าน RW_DB_HOST/RW_DB_NAME จาก $ENVF ไม่ได้"; exit 1; fi;` +
        ` umask 077; mkdir -p "$BK";` +
        ` OUT="$BK/${"${D}"}_$(date +%Y%m%d-%H%M%S).dump";` +
        ` PGPASSWORD=${shq(mig.db_pwd)} PGSSLMODE=require pg_dump -h "$H" -p "\${P:-5432}" -U ${shq(mig.db_user)} -Fc -d "$D" > "$OUT";` +
        // อ่าน TOC กลับ = จับไฟล์ที่เขียนไม่ครบ ก่อนจะเชื่อว่ามี backup แล้ว
        ` pg_restore -l "$OUT" > /dev/null;` +
        ` ls -1t "$BK"/*.dump 2>/dev/null | tail -n +6 | xargs -r rm -f;` +
        ` echo "OK $OUT ($(du -h "$OUT" | cut -f1))"`;

      console.log("cmd", `pg_dump -Fc <RW_DB_NAME> -> ${bkDir}/<db>_<timestamp>.dump (เก็บ 5 ชุดล่าสุด)`);
      const rb = await this.execQuiet(bkCmd, ssh);
      if (rb.stdout) console.log("stdout : predeploy backup", rb.stdout.trim());
      if (rb.stderr) console.log("stderr : predeploy backup", rb.stderr.trim());
      if (rb.code !== 0) {
        // สำรองไม่สำเร็จ = ไม่มีทางถอย -> ห้าม migrate ต่อ
        console.log("MIGRATION FAIL: สำรอง DB ก่อน migrate ไม่สำเร็จ — ยกเลิกการ migrate");
        return false;
      }
    } else {
      console.log("predeploy backup: ข้าม (migration.is_db_backup ไม่ใช่ 'Y')");
    }

    // ---- 3) ลงมือ migrate ------------------------------------------------
    // db name ใช้ RW_DB_NAME จาก .env ใน image — ส่งเฉพาะ user/password ของ db user ที่มีสิทธิ์ DDL
    // ห้ามใช้ runRaw — มันจะ log ทั้งคำสั่งซึ่งมี password; runKnex log แบบ redact เอง
    const r = await this.runKnex("migrate:latest", knex, ssh);
    if (r.blocked) return false;
    if (r.stdout) console.log("stdout : knex migrate:latest", r.stdout);
    if (r.stderr) console.log("stderr : knex migrate:latest", r.stderr);
    if (r.code !== 0) {
      console.log("MIGRATION FAIL: knex migrate:latest exit code", r.code);
      return false;
    }
    console.log("MIGRATION SUCCESS");
    return true;
  },

  // -------- ops commands --------
  status: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    await this.runRaw(`${sudo} docker service ps ${service} --no-trunc`, ssh, "service ps");
    return await this.runRaw(`${sudo} docker service ls --filter "name=${service}"`, ssh, "service ls");
  },

  logs: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    return await this.runRaw(`${sudo} docker service logs --tail 200 ${service}`, ssh, "service logs");
  },

  // ย้อนเฉพาะ image ของ service — ไม่แตะ DB และไม่รัน migration rollback/down (schema คงเดิม)
  rollback: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    console.log("หมายเหตุ: ย้อนเฉพาะ image ของ service — schema DB คงเดิม (tool นี้ไม่รัน migration rollback/down)");
    return await this.runRaw(`${sudo} docker service rollback --quiet --detach=false ${service}`, ssh, "service rollback");
  },

  // force redeploy (restart) replicas แบบ rolling โดยไม่เปลี่ยน image
  restart: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    return await this.runRaw(
      `${sudo} docker service update --force --no-resolve-image --quiet --update-order start-first --detach=false ${service}`,
      ssh,
      "service force restart"
    );
  },

  scale: async function (_config, ssh, replicas) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    return await this.runRaw(`${sudo} docker service scale ${service}=${replicas}`, ssh, "service scale");
  },

  remove: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    return await this.runRaw(`${sudo} docker service rm ${service}`, ssh, "service rm");
  },
};
