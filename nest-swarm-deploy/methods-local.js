const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs-extra");
const rimraf = require("rimraf");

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
      setTimeout(() => {
        resolve(true);
      }, time);
    }),

  // build งานฝั่ง client ผ่าน docker แล้วดึง dist ออกมา zip เป็น dist.tar.gz
  // (เหมือน flow เดิม — image base ใช้ build, ได้ dist ออกมาเป็น artifact ส่งขึ้น server)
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

  build: async function (deployJsonName = "config.json") {
    let cwd_process = process.cwd();
    let build_image = null;
    try {
      let config = require(path.resolve(cwd_process, deployJsonName));
      build_image = `${config.appBuild}:latest`;
      // ล้าง deploy/ ก่อน docker cp ทุกครั้ง — docker cp ลงโฟลเดอร์ที่มีอยู่แล้วจะ "merge" ไฟล์เข้าไป
      // ไฟล์ที่ถูกลบ/เปลี่ยนชื่อใน src จึงค้างจาก build รอบก่อนแล้วติดไปใน dist.tar.gz · เทสต์: ../deploy-folder-reset.test.js
      const deployDir = JSON.stringify(`${cwd_process}/deploy`);
      const resetDeployDir = `rm -rf ${deployDir} && mkdir -p ${deployDir}`;
      if (typeof config.multiapp !== "undefined" && config.multiapp === true) {
        let command1 = `cd ../.. && docker build --build-arg APP_NAME=${config.appBuild} -t ${config.appBuild}:latest .`;
        await this.runCommand(command1);
        let command2 = `cd ../.. && ${resetDeployDir} && CONTAINER_ID=$(docker create ${config.appBuild}:latest) && docker cp $CONTAINER_ID:/app/dist/apps/${config.appBuild} ${cwd_process}/deploy && docker rm $CONTAINER_ID`;
        await this.runCommand(command2);
        if (fs.existsSync(`${cwd_process}/deploy/${config.appBuild}`)) {
          console.log("----------------Have dist folder------------------");
          if (fs.existsSync(`${cwd_process}/deploy/${config.appBuild}/.env`)) {
            await this.runCommand(`rm ${cwd_process}/deploy/${config.appBuild}/.env`);
          }
          let command3 = `cd ${cwd_process}/deploy && tar --no-xattrs --no-mac-metadata -czf ${cwd_process}/dist.tar.gz ${config.appBuild}`;
          await this.runCommand(command3);
        } else {
          console.log("----------------NO Have dist folder------------------");
          if (fs.existsSync(`${cwd_process}/deploy/.env`)) {
            await this.runCommand(`rm ${cwd_process}/deploy/.env`);
          }
          let command3 = `cd ${cwd_process} && mv ${cwd_process}/deploy ${cwd_process}/dist && tar --no-xattrs --no-mac-metadata -czf ${cwd_process}/dist.tar.gz dist && rm -rf ${cwd_process}/dist`;
          await this.runCommand(command3);
        }
      } else {
        let command1 = `cd .. && docker build -t ${config.appBuild}:latest .`;
        await this.runCommand(command1);
        let command2 = `cd .. && ${resetDeployDir} && CONTAINER_ID=$(docker create ${config.appBuild}:latest) && docker cp $CONTAINER_ID:/app/dist ${cwd_process}/deploy && docker rm $CONTAINER_ID`;
        await this.runCommand(command2);
        if (fs.existsSync(`${cwd_process}/deploy/dist`)) {
          console.log("dist folder exist");
          let command3 = `cd ${cwd_process}/deploy && tar --no-xattrs --no-mac-metadata -czf ${cwd_process}/dist.tar.gz dist`;
          await this.runCommand(command3);
        } else {
          let command3 = `cd ${cwd_process} && mv ${cwd_process}/deploy ${cwd_process}/dist && tar --no-xattrs --no-mac-metadata -czf ${cwd_process}/dist.tar.gz dist && rm -rf ${cwd_process}/dist`;
          await this.runCommand(command3);
        }
      }
      console.log("building SUCCESS");
      return true;
    } catch (err) {
      console.log(err);
      return false;
    } finally {
      await this.cleanupLocalDocker(build_image);
    }
  },

  remove: async function () {
    let cwd_process = process.cwd();
    if (fs.existsSync(`${cwd_process}/dist.tar.gz`)) {
      await this.removeFolder(`${cwd_process}/dist.tar.gz`);
    }
    if (fs.existsSync(`${cwd_process}/deploy`)) {
      await this.removeFolder(`${cwd_process}/deploy`);
    }
    console.log("clear local artifact SUCCESS");
  },
};
