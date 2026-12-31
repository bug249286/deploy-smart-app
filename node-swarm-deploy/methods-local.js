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
      setTimeout(() => resolve(true), time);
    }),

  // plain Node.js ไม่ต้อง compile -> packaging ฝั่ง client = tar โฟลเดอร์ src ดิบๆ
  // (node_modules มาจาก base image ที่ build จาก package.json บน server)
  build: async function (deployJsonName = "config.json") {
    let cwd_process = process.cwd();
    try {
      require(path.resolve(cwd_process, deployJsonName));
      // app/src อยู่ระดับ .. (ปรับ path ให้ตรงโครงสร้างจริงได้)
      await this.runCommand(`cd .. && tar --no-xattrs --no-mac-metadata -czf ${cwd_process}/src.tar.gz src`);
      console.log("building SUCCESS");
      return true;
    } catch (err) {
      console.log(err);
      return false;
    }
  },

  remove: async function () {
    let cwd_process = process.cwd();
    if (fs.existsSync(`${cwd_process}/src.tar.gz`)) {
      await this.removeFolder(`${cwd_process}/src.tar.gz`);
    }
    console.log("clear local artifact SUCCESS");
  },
};
