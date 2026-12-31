#! /usr/bin/env node
const { program } = require("commander");
const Local = require("./methods-local");
const Remote = require("./methods-remote");
const Base = require("./remote-image-base");

program.version("1.0.0");

function pickConfig(ctx) {
  return ctx.config !== undefined && ctx.config !== true ? ctx.config : "config.json";
}

// ตรวจ config ก่อนยิงคำสั่งใดๆ เพื่อกัน shell injection / ค่าผิดรูปแบบที่จะ break การ deploy
function validateConfig(c) {
  const errs = [];
  const name = /^[A-Za-z0-9_.-]+$/;
  const num = (v) => /^\d+$/.test(String(v));
  if (!c || typeof c !== "object") return ["config ไม่ถูกต้อง"];
  if (!c.server || !c.server.host) errs.push("ต้องมี server.host");
  if (!c.appName || !name.test(c.appName)) errs.push("appName ต้องเป็น [A-Za-z0-9_.-]");
  if (c.serviceName && !name.test(c.serviceName)) errs.push("serviceName ต้องเป็น [A-Za-z0-9_.-]");
  if (!c.basename || !name.test(c.basename)) errs.push("basename ต้องเป็น [A-Za-z0-9_.-]");
  if (c.network && !name.test(c.network)) errs.push("network ต้องเป็น [A-Za-z0-9_.-]");
  // port_publish เป็น optional — service ภายใน (backend) ที่คุยผ่าน overlay ไม่ต้องเปิด port ออก host
  if (c.port_publish && !num(c.port_publish)) errs.push("port_publish ต้องเป็นตัวเลข");
  if (!c.port_publish && !c.port_app) errs.push("ต้องมี port_app (internal service) หรือ port_publish");
  if (c.port_app && !num(c.port_app)) errs.push("port_app ต้องเป็นตัวเลข");
  if (c.replicas !== undefined && !num(c.replicas)) errs.push("replicas ต้องเป็นตัวเลข");
  if (c.attach_containers !== undefined) {
    if (!Array.isArray(c.attach_containers)) errs.push("attach_containers ต้องเป็น array");
    else for (const n of c.attach_containers) if (!name.test(String(n))) errs.push(`attach_containers มีชื่อไม่ถูกต้อง: ${n}`);
  }
  return errs;
}

async function withSsh(ctx, fn) {
  const config_json = Remote.config(pickConfig(ctx));
  const ssh = await Remote.connect(config_json);
  if (!ssh) {
    console.log("เชื่อมต่อ server ไม่ได้");
    return;
  }
  try {
    await fn(config_json, ssh);
  } finally {
    ssh.dispose();
  }
}

program
  .command("start")
  .description("Deploy แบบ zero-downtime ผ่าน Docker Swarm (rolling update)")
  .option("-c, --config [type]", "Config File")
  .action(async function () {
    const config_json = Remote.config(pickConfig(this));
    const errs = validateConfig(config_json);
    if (errs.length) {
      console.log("config ไม่ผ่านการตรวจ:\n - " + errs.join("\n - "));
      return;
    }
    const ssh = await Remote.connect(config_json);
    if (!ssh) return console.log("เชื่อมต่อ server ไม่ได้");

    try {
      // 0) base image version จาก package.json
      await Base.check_package();

      // 1) ตรวจ docker + เปิด swarm + เตรียม network
      if (!(await Remote.checkHost(ssh))) return console.log("checkHost FAIL");
      if (!(await Remote.ensureSwarm(config_json, ssh))) return console.log("ensureSwarm FAIL");
      if (!(await Remote.ensureNetwork(config_json, ssh))) return console.log("ensureNetwork FAIL");
      // ต่อ container ภายนอก (redis/nats/postgres) เข้า overlay แบบ idempotent
      await Remote.attachContainers(config_json, ssh);

      // 2) เตรียม base image บน server (build เฉพาะตอน package.json เปลี่ยน)
      //    ensureBaseImage = build แบบกัน race เมื่อหลาย service (basename เดียวกัน) deploy พร้อมกัน
      //    -> มีแค่ service แรกที่ build base จริง ที่เหลือรอ lock แล้ว reuse ตัวเดียวกัน
      const isRemoteBase = await Base.existsRemoteImage(config_json, ssh);
      if (isRemoteBase === false) {
        console.log("Base image ยังไม่มี/เปลี่ยน -> เตรียม base image บน server (locked, กัน deploy พร้อมกัน)");
        if ((await Base.ensureBaseImage(config_json, ssh)) === false) return console.log("Base.ensureBaseImage FAIL");
      }

      // 3) build artifact ฝั่ง client
      if (!(await Local.build())) return console.log("BUILD (local) FAIL");

      // 4) ส่ง artifact ขึ้น server + แตกไฟล์
      if ((await Remote.initHost(config_json, ssh)) === false) return console.log("initHost FAIL");
      if ((await Remote.upToServer(config_json, ssh)) === false) return console.log("upToServer FAIL");
      if ((await Remote.upzip(config_json, ssh)) === false) return console.log("upzip FAIL");

      // 5) build release image บางๆ + service create/update (zero-downtime)
      if ((await Remote.deployService(config_json, ssh)) === false) {
        console.log("------- DEPLOY STATUS FAIL -------");
        return;
      }

      // 6) ยืนยัน converge จริง — ถ้าไม่ converge ถือว่า deploy ไม่สำเร็จ
      const converged = await Remote.waitConverge(config_json, ssh);
      await Remote.clean(config_json, ssh);
      await Remote.deleteFiles(config_json, ssh);
      await Local.remove();

      if (converged) {
        console.log("------- DEPLOY STATUS SUCCESS (zero-downtime) -------");
      } else {
        console.log("------- DEPLOY STATUS FAIL: service ไม่ converge (อาจโดน swarm rollback) ตรวจ `status`/`logs` -------");
      }
    } finally {
      ssh.dispose();
    }
  });

program
  .command("rollback")
  .description("ย้อนกลับไป release ก่อนหน้า (Swarm rollback)")
  .option("-c, --config [type]", "Config File")
  .action(async function () {
    await withSsh(this, async (c, ssh) => {
      await Remote.rollback(c, ssh);
      console.log("------- ROLLBACK DONE -------");
    });
  });

program
  .command("restart")
  .description("Force redeploy replicas แบบ rolling (ไม่เปลี่ยน image)")
  .option("-c, --config [type]", "Config File")
  .action(async function () {
    await withSsh(this, async (c, ssh) => {
      await Remote.restart(c, ssh);
      console.log("------- RESTART DONE -------");
    });
  });

program
  .command("status")
  .description("ดูสถานะ service")
  .option("-c, --config [type]", "Config File")
  .action(async function () {
    await withSsh(this, async (c, ssh) => {
      await Remote.status(c, ssh);
    });
  });

program
  .command("logs")
  .description("ดู log ล่าสุดของ service")
  .option("-c, --config [type]", "Config File")
  .action(async function () {
    await withSsh(this, async (c, ssh) => {
      await Remote.logs(c, ssh);
    });
  });

program
  .command("scale <replicas>")
  .description("ปรับจำนวน replicas")
  .option("-c, --config [type]", "Config File")
  .action(async function (replicas) {
    if (!/^\d+$/.test(replicas)) return console.log("replicas ต้องเป็นตัวเลข");
    await withSsh(this, async (c, ssh) => {
      await Remote.scale(c, ssh, replicas);
      console.log("------- SCALE DONE -------");
    });
  });

program
  .command("clean")
  .description("ลบ release image เก่า")
  .option("-c, --config [type]", "Config File")
  .action(async function () {
    await withSsh(this, async (c, ssh) => {
      await Remote.clean(c, ssh);
      console.log("------- CLEAN DONE -------");
    });
  });

program
  .command("remove")
  .description("ลบ service ออกจาก Swarm")
  .option("-c, --config [type]", "Config File")
  .action(async function () {
    await withSsh(this, async (c, ssh) => {
      await Remote.remove(c, ssh);
      console.log("------- REMOVE DONE -------");
    });
  });

program.parse(process.argv);
