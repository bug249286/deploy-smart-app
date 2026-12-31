const { NodeSSH } = require("node-ssh");
const path = require("path");
const fs = require("fs-extra");

// artifact ที่ deploy tool นี้จัดการ (nuxt = .output)
const ARTIFACT = ".output";
const ARTIFACT_TAR = "output.tar.gz";
const COPY_TARGET = "/usr/src/app/.output";
const DEFAULT_PORT_APP = "3000";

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

    // หลังแตกจะได้โฟลเดอร์ ${ARTIFACT}/ -> ทำให้เป็น ${ARTIFACT}/
    const inner = ARTIFACT;
    r = await this.runRaw(
      `cd ${appDir} && if [ -d "_extract/${inner}" ]; then mv "_extract/${inner}" ${ARTIFACT}; else mv _extract ${ARTIFACT}; fi && rm -rf _extract`,
      ssh,
      "normalize artifact folder"
    );
    if (r.code !== 0) return false;
    const check = await this.runRaw(
      `cd ${appDir} && [ -d "${ARTIFACT}" ] && echo yes || echo noop`,
      ssh,
      "verify artifact"
    );
    return /yes/.test(check.stdout);
  },

  // เขียน Dockerfile.release บน server (ตามค่า useEnv) แล้ว build release image บางๆ
  // จากนั้น create (ครั้งแรก) หรือ update (rolling zero-downtime)
  deployService: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
    const appDir = `${_config.server.deploymentDir}/${_config.appName}`;

    let _version_ = fs.readFileSync("image-base-version", "utf8").toString().trim();
    const baseImage = `${_config.basename}:${_version_}`;
    const buildId = new Date().getTime();
    const releaseImage = `${_config.appName}:release-${buildId}`;

    // 1) สร้าง Dockerfile.release (literal ${BASE} -> ใช้ --build-arg ตอน build)
    let dfLines = ["ARG BASE", "FROM ${BASE}", `COPY ${ARTIFACT} ${COPY_TARGET}`];
    if (_config.useEnv === true) {
      dfLines.push("COPY .env /usr/src/app/.env");
    }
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
      // sync --health-cmd ทุกครั้ง เผื่อ service ถูกสร้างไว้ก่อนมี override (หรือ config เปลี่ยน)
      // sync log flags ด้วยเหตุผลเดียวกัน — service ที่สร้างไว้ก่อนจะได้เพดาน log ตอน deploy รอบถัดไป
      r = await this.runSpin(
        `${sudo} docker service update --image ${releaseImage} --no-resolve-image --quiet --health-cmd ${JSON.stringify(
          this.healthCheckCmd(_config)
        )} ${this.logFlags(
          _config
        ).join(" ")} --update-order start-first --update-failure-action rollback --update-monitor ${
          _config.update_monitor || "10s"
        } --update-delay ${_config.update_delay || "5s"} --detach=false ${service}`,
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

  // HEALTHCHECK command (shell form) ที่ override ของ image
  // เกณฑ์ healthy: status < health_ok_below (default 500)
  // -> "ได้ HTTP response กลับมา (รวม 404) = process มีชีวิต" fail เฉพาะ 5xx/ต่อไม่ติด
  // เหมาะกับ gateway/แอปที่ไม่มี route /health ตอบ 200 (ตั้ง health_ok_below=400 ถ้าอยากเข้มแบบเดิม)
  healthCheckCmd: function (_config) {
    const port_app = _config.port_app || DEFAULT_PORT_APP;
    const healthPath = _config.health_path || "/health";
    const healthOkBelow = _config.health_ok_below || 500;
    return `node -e 'require(\"http\").get(\"http://127.0.0.1:${port_app}${healthPath}\",r=>process.exit(r.statusCode<${healthOkBelow}?0:1)).on(\"error\",()=>process.exit(1))'`;
  },

  // flags จำกัดขนาด docker log — ★ ไม่ทำอะไรเลยถ้าไม่ตั้ง log_max_size ใน config
  //
  // ปัญหาที่แก้: swarm ไม่มี default ให้ ถ้า daemon ก็ไม่ได้ตั้ง `log-opts` ไว้
  // container จะเขียน json-file โตไม่มีเพดานจนกว่าจะถูกลบทิ้ง ที่ผ่านมารอดเพราะ
  // deploy บ่อย (แต่ละ deploy = container ใหม่ log เริ่มนับศูนย์) ซึ่งไม่ใช่การป้องกัน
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
    // override HEALTHCHECK ของ image ที่ระดับ service (ไม่ต้อง rebuild base image)
    const healthCmd = this.healthCheckCmd(_config);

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
      // override timing ของ HEALTHCHECK ให้ปรับได้ตาม config (เผื่อ boot ช้า)
      `--health-start-period ${_config.health_start_period || "20s"}`,
      `--health-interval ${_config.health_interval || "5s"}`,
      `--health-timeout ${_config.health_timeout || "3s"}`,
      `--health-retries ${_config.health_retries || "5"}`,
      `--health-cmd ${JSON.stringify(healthCmd)}`,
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
      //    เคสจริง 2026-08-10 (erp-www): task ใหม่ 500 ทุก request -> healthcheck ไม่ผ่าน ->
      //    swarm rollback กลับ image เก่า แต่ replicas ยังโชว์ 1/1 ของ task ที่ rollback แล้ว
      //    -> ถ้าเชื่อแค่ replicas จะรายงาน SUCCESS ทั้งที่ deploy ล้มเหลว (หลงไป 4 รอบ)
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
    let cmd =
      `imgs=$(docker images "${_config.appName}" --format "{{.ID}} {{.Tag}}" | grep "release-" | sort -k2 -r | tail -n +3 | awk '{print $1}'); ` +
      `[ -n "$imgs" ] && ${sudo} docker rmi -f $imgs || echo 'nothing to prune'; ` +
      `${sudo} docker image prune --filter="dangling=true" -f`;
    return await this.runRaw(cmd, ssh, "clean old release images");
  },

  deleteFiles: async function (_config, ssh) {
    console.log(`Start cleanup uploaded artifacts (เก็บ ${ARTIFACT} ไว้สำหรับ build ครั้งหน้าได้)`);
    const appDir = `${_config.server.deploymentDir}/${_config.appName}`;
    return await this.runRaw(`rm -f ${appDir}/${ARTIFACT_TAR}`, ssh, "remove artifact tar");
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

  rollback: async function (_config, ssh) {
    const sudo = _config.server.sudo || "";
    const service = this.serviceName(_config);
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
