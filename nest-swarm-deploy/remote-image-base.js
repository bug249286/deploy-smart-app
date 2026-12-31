const { NodeSSH } = require("node-ssh");
const path = require("path");
const fs = require("fs-extra");
const md5 = require("md5");

module.exports = {
  rem: (s) => {
    return s.toString().replace(/\s+/g, "");
  },

  // คำนวณ version ของ base image จาก md5 ของ package.json
  // ถ้า package.json เปลี่ยน -> version เปลี่ยน -> base image จะถูก rebuild ใหม่
  check_package: async function () {
    console.log("START CHECK IMAGE VERSION");
    let cwd_process = process.cwd();
    let config = require(path.resolve(cwd_process, "./config.json"));
    let file_package = path.resolve(cwd_process, "./package.json");
    let file_package_lock = path.resolve(cwd_process, "./package-lock.json");
    let current_package = path.resolve(cwd_process, config.packageJsonPath);
    if (!fs.existsSync(file_package)) {
      fs.copySync(current_package, file_package);
      fs.copySync(current_package.replace("package.json", "package-lock.json"), file_package_lock);
      let pkg = fs.readJsonSync(file_package);
      let prettyPackage = md5(this.rem(JSON.stringify(pkg, null, 2)));
      fs.writeFileSync("image-base-version", prettyPackage);
      return true;
    }
    let prettyPackage1 = md5(this.rem(JSON.stringify(fs.readJsonSync(file_package), null, 2)));
    let prettyPackage2 = md5(this.rem(JSON.stringify(fs.readJsonSync(current_package), null, 2)));
    if (prettyPackage1 !== prettyPackage2) {
      fs.copySync(current_package, file_package);
      fs.copySync(current_package.replace("package.json", "package-lock.json"), file_package_lock);
      fs.writeFileSync("image-base-version", prettyPackage2);
    } else {
      if (!fs.existsSync("image-base-version")) {
        fs.writeFileSync("image-base-version", prettyPackage2);
      }
    }
    // package.json ตรงกับ root ได้แม้ lock ยังไม่เคยถูก copy (โฟลเดอร์ .deploy* ถูก gitignore) -> เติมให้ครบ
    if (!fs.existsSync(file_package_lock)) {
      fs.copySync(current_package.replace("package.json", "package-lock.json"), file_package_lock);
    }
    return true;
  },

  config: (deployJsonName = "config.json") => {
    let cwd_process = process.cwd();
    return require(path.resolve(cwd_process, deployJsonName));
  },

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

  // รันคำสั่งแล้วตัดสินผลจาก exit code (ไม่เดาจาก stderr ที่อาจมีคำว่า error ปกติ)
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

  initHost: async function (_config, ssh) {
    console.log("Start check base resource folder");
    await this.runRaw(
      `cd ${_config.server.deploymentDir} && mkdir -p ${_config.basename}`,
      ssh,
      "create base folder"
    );
    const r = await this.runRaw(
      `cd ${_config.server.deploymentDir} && [ -d "${_config.basename}" ] && echo "yes" || echo "noop"`,
      ssh,
      "check base folder"
    );
    if (r.code !== 0 || /noop/.test(r.stdout)) {
      console.log("Base folder not exists");
      return false;
    }
    return true;
  },

  // อัปโหลด Dockerfile (base) + package.json + lock ขึ้น server เพื่อ build base image
  upToServer: async function (_config, ssh) {
    console.log("Start upload Base Resource (Dockerfile + package.json)");
    try {
      let cwd_process = process.cwd();
      await ssh.putFile(
        (fs.existsSync(path.resolve(cwd_process, "..", "DockerfileProduction")) ? path.resolve(cwd_process, "..", "DockerfileProduction") : `${cwd_process}/DockerfileProduction`),
        `${_config.server.deploymentDir}/${_config.basename}/Dockerfile`
      );
      await ssh.putFile(
        `${cwd_process}/package.json`,
        `${_config.server.deploymentDir}/${_config.basename}/package.json`
      );
      await ssh.putFile(
        `${cwd_process}/package-lock.json`,
        `${_config.server.deploymentDir}/${_config.basename}/package-lock.json`
      );
      if (Array.isArray(_config.copyfiles) && _config.copyfiles.length > 0) {
        for (let file of _config.copyfiles) {
          await ssh.putFile(
            `${cwd_process}/${file}`,
            `${_config.server.deploymentDir}/${_config.basename}/${file}`
          );
        }
      }
      console.log("Upload Base Resource Success");
    } catch (err) {
      console.log("Upload Base Resource Fail", err);
      return false;
    }
    return true;
  },

  existsRemoteImage: async function (_config, ssh) {
    let _version_ = fs.readFileSync("image-base-version", "utf8");
    if (_version_) _version_ = _version_.toString().trim();
    const r = await this.runRaw(
      `[ -z "$(docker images -q ${_config.basename}:${_version_})" ] && echo 'N' || echo 'Y'`,
      ssh,
      "check base image on server"
    );
    console.log(`${_config.basename}:${_version_}`, r.stdout.trim());
    // ถ้าเช็คไม่ได้ ให้ถือว่าไม่มี (จะ build ใหม่) ปลอดภัยกว่าการ crash
    if (r.code !== 0) return false;
    return r.stdout.trim() === "Y";
  },

  buildImage: async function (_config, ssh) {
    console.log("---------- Build BASE Image ON SERVER ----------");
    let _version_ = fs.readFileSync("image-base-version", "utf8");
    if (_version_) _version_ = _version_.toString().trim();
    const cmd = `cd ${_config.server.deploymentDir}/${_config.basename} && ${_config.server.sudo} DOCKER_BUILDKIT=1 docker build -t ${_config.basename}:${_version_} .`;
    const r = await this.runRaw(cmd, ssh, "Build BASE Image ON SERVER");
    if (r.code !== 0) {
      console.log("Build BASE Image FAIL");
      return false;
    }
    return true;
  },

  // เตรียม base image แบบกัน race เมื่อหลาย service (basename เดียวกัน) deploy พร้อมกัน
  // ปัญหาเดิม: existsRemoteImage -> buildImage ไม่ atomic + ทุก service ใช้โฟลเดอร์ build เดียวกัน
  //   -> service ที่ยิงพร้อมกันเห็น "ยังไม่มี base" พร้อมกันหมด แล้วต่างคนต่าง build (เปลือง npm ci หลายรอบ + upload ชนกัน)
  // วิธีแก้:
  //   1) แต่ละ service upload build context เข้า staging ของตัวเอง (.base-build-<appName>) -> ไม่มีการเขียนทับไฟล์กัน
  //   2) build อยู่ใต้ flock (lock บน server) + เช็ค image ซ้ำในล็อก -> มีแค่ service แรกที่ได้ lock และยังไม่มี image เท่านั้นที่ build จริง
  //      ที่เหลือรอ lock เสร็จแล้วเช็คซ้ำเจอ image -> ข้าม build
  ensureBaseImage: async function (_config, ssh) {
    let _version_ = fs.readFileSync("image-base-version", "utf8");
    if (_version_) _version_ = _version_.toString().trim();
    const sudo = _config.server.sudo || "";
    const baseTag = `${_config.basename}:${_version_}`;
    const deployDir = _config.server.deploymentDir;
    const stagingDir = `${deployDir}/.base-build-${_config.appName}`; // unique ต่อ service กัน upload ชนกัน
    const lockFile = `${deployDir}/${_config.basename}.base.lock`; // lock ร่วม (ผูกกับ basename)

    // 1) staging dir สะอาดเฉพาะ service นี้
    const mk = await this.runRaw(`rm -rf ${stagingDir} && mkdir -p ${stagingDir}`, ssh, "prepare base staging");
    if (mk.code !== 0) return false;

    // 2) upload Dockerfile (base) + package.json + lock เข้า staging
    try {
      let cwd_process = process.cwd();
      await ssh.putFile(
        (fs.existsSync(path.resolve(cwd_process, "..", "DockerfileProduction")) ? path.resolve(cwd_process, "..", "DockerfileProduction") : `${cwd_process}/DockerfileProduction`),
        `${stagingDir}/Dockerfile`
      );
      await ssh.putFile(`${cwd_process}/package.json`, `${stagingDir}/package.json`);
      await ssh.putFile(`${cwd_process}/package-lock.json`, `${stagingDir}/package-lock.json`);
      if (Array.isArray(_config.copyfiles) && _config.copyfiles.length > 0) {
        for (let file of _config.copyfiles) {
          await ssh.putFile(`${cwd_process}/${file}`, `${stagingDir}/${file}`);
        }
      }
    } catch (err) {
      console.log("Upload base staging Fail", err);
      await this.runRaw(`rm -rf ${stagingDir}`, ssh, "cleanup base staging");
      return false;
    }

    // 3) build ใต้ flock + re-check (atomic): มีแค่ตัวแรกที่ build จริง ที่เหลือ skip
    //    -w 1200 = รอ lock ได้สูงสุด 20 นาที (กันค้างถาวรถ้า build แรกพัง) จากนั้นจะไปยืนยันด้วย existsRemoteImage อีกชั้น
    const buildScript =
      `flock -w 1200 ${lockFile} sh -c '` +
      `if [ -z "$(docker images -q ${baseTag})" ]; then ` +
      `echo BUILDING_BASE ${baseTag}; cd ${stagingDir} && ${sudo} DOCKER_BUILDKIT=1 docker build -t ${baseTag} . ; ` +
      `else echo BASE_ALREADY_EXISTS ${baseTag}; fi'`;
    await this.runRaw(buildScript, ssh, "ensure base image (locked)");
    await this.runRaw(`rm -rf ${stagingDir}`, ssh, "cleanup base staging");

    // 4) ยืนยันผลจาก image จริง (กันกรณี flock timeout แต่ service อื่น build ให้แล้ว / หรือ build แรกพัง)
    return await this.existsRemoteImage(_config, ssh);
  },
};
