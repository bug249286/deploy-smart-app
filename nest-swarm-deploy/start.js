#! /usr/bin/env node
const { program } = require("commander");
const Local = require("./methods-local");
const Remote = require("./methods-remote");
const Base = require("./remote-image-base");

program.version("1.0.0");

function pickConfig(ctx) {
  // commander v7+ เก็บ option ไว้ใน .opts() ไม่ได้แปะบน command object ตรงๆ
  // (แบบเดิมทำให้ -c ถูกเมิน แล้ว fallback ไป config.json เงียบๆ = deploy ผิด service ได้)
  const opts = typeof ctx.opts === "function" ? ctx.opts() : ctx;
  return opts.config !== undefined && opts.config !== true ? opts.config : "config.json";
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
  // migration = รัน knex migrate:latest หลัง deploy (optional)
  // ต้องเป็น db user ที่มีสิทธิ์ ALTER/CREATE TABLE (คนละตัวกับ user ของ app)
  if (c.migration !== undefined) {
    if (typeof c.migration !== "object" || c.migration === null) errs.push("migration ต้องเป็น object");
    else {
      const m = c.migration;
      if (m.is_run !== undefined && !/^[YN]$/.test(String(m.is_run))) errs.push("migration.is_run ต้องเป็น 'Y' หรือ 'N'");
      // is_db_backup = 'Y' -> pg_dump DB ของ service นี้เก็บไว้ก่อน migrate (เก็บ 5 ชุดล่าสุด)
      // ไม่ระบุ = ไม่ทำ (ค่าเดิมของทุกโปรเจกต์ที่มีอยู่จึงไม่เปลี่ยนพฤติกรรม)
      if (m.is_db_backup !== undefined && !/^[YN]$/.test(String(m.is_db_backup)))
        errs.push("migration.is_db_backup ต้องเป็น 'Y' หรือ 'N'");
      if (m.is_run === "Y") {
        // db_name ไม่ต้องระบุ — knexfile-deploy.js ใช้ RW_DB_NAME จาก .env ใน image
        for (const k of ["db_user", "db_pwd"]) if (!m[k]) errs.push(`migration.${k} ต้องระบุเมื่อ migration.is_run = 'Y'`);
        if (m.db_user && !name.test(String(m.db_user))) errs.push("migration.db_user ต้องเป็น [A-Za-z0-9_.-]");
      }
    }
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

      // 7) รัน DB migration หลัง deploy เสร็จ (เมื่อ migration.is_run = 'Y')
      //    exec เข้า container ที่เพิ่งขึ้น -> ต้อง converge ก่อนเท่านั้น
      //    null = ไม่ได้สั่งรัน, true/false = ผลการรัน
      let migrated = null;
      if (config_json.migration && config_json.migration.is_run === "Y") {
        if (converged) {
          migrated = await Remote.migrate(config_json, ssh);
        } else {
          console.log("ข้าม migration: service ยังไม่ converge (รันเองภายหลังด้วยคำสั่ง `migrate`)");
          migrated = false;
        }
      }

      await Remote.clean(config_json, ssh);
      await Remote.deleteFiles(config_json, ssh);
      await Local.remove();

      if (!converged) {
        console.log("------- DEPLOY STATUS FAIL: service ไม่ converge (อาจโดน swarm rollback) ตรวจ `status`/`logs` -------");
      } else if (migrated === false) {
        console.log("------- DEPLOY SUCCESS แต่ MIGRATION FAIL — ตรวจ log ด้านบน แล้วรันซ้ำด้วยคำสั่ง `migrate` -------");
      } else if (migrated === true) {
        console.log("------- DEPLOY + MIGRATION SUCCESS (zero-downtime) -------");
      } else {
        console.log("------- DEPLOY STATUS SUCCESS (zero-downtime) -------");
      }
    } finally {
      ssh.dispose();
    }
  });

program
  .command("migrate")
  .description("รัน knex migrate:latest ใน container ของ service (ใช้ซ้ำได้เมื่อ migration fail ตอน deploy)")
  .option("-c, --config [type]", "Config File")
  .action(async function () {
    await withSsh(this, async (c, ssh) => {
      // คำสั่งตรงไม่สน is_run — แต่ต้องมี credential ครบ
      const m = c.migration || {};
      const miss = ["db_user", "db_pwd"].filter((k) => !m[k]);
      if (miss.length) {
        console.log("config.migration ไม่ครบ ต้องมี: " + miss.join(", "));
        return;
      }
      const ok = await Remote.migrate(c, ssh);
      console.log(ok ? "------- MIGRATION SUCCESS -------" : "------- MIGRATION FAIL -------");
    });
  });

program
  .command("rollback")
  .description("ย้อน image ไป release ก่อนหน้า (Swarm rollback) — ไม่แตะ DB / ไม่รัน migration rollback-down")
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
