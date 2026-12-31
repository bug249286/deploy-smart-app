# nest-swarm-deploy

Deploy NestJS แบบ **zero-downtime** ผ่าน **Docker Swarm** (single-node ก็ได้)

## ทำไม zero-downtime ได้

- app เป็น `node dist/main.js` (ไม่มี pm2) → reload ในตัวไม่ได้ ต้องสลับ container
- topology: **nginx อยู่คนละเครื่อง ชี้มาที่ `app_ip:PORT` คงที่**
- Swarm มี **routing mesh** ผูก `PORT` ไว้ที่ host ตลอด → nginx ไม่ต้องแก้อะไร
- `docker service update --update-order start-first` + `HEALTHCHECK` ในภาพ →
  ขึ้น task ใหม่ให้ healthy **ก่อน** แล้วค่อย drain ตัวเก่า = ไม่มีช่วงดับ + auto rollback

## Flow

```
1. base image จาก package.json (rebuild เฉพาะตอน package.json เปลี่ยน)
2. build dist ฝั่ง client ผ่าน docker -> dist.tar.gz -> ส่งขึ้น server
3. (server) แตก dist
4. (server) build release image บางๆ:  FROM base + COPY dist   (เร็ว เพราะ reuse node_modules)
5. (server) docker service create/update -> Swarm rolling zero-downtime
```

## ตั้งค่าครั้งเดียวบน server

```bash
docker swarm init                 # ถ้าหลาย IP: --advertise-addr <app_ip>  (ตั้ง advertiseAddr ใน config ได้)
# network จะถูกสร้างให้อัตโนมัติ (overlay attachable) ตามค่า config.network
```

> ครั้งแรกที่สั่ง `start` ตัว tool จะ `swarm init` + สร้าง network + `service create` ให้เอง

## config.json

| key | ความหมาย |
|---|---|
| `appName` / `serviceName` | ชื่อ app / ชื่อ swarm service (ดีฟอลต์ = appName) |
| `basename` | ชื่อ base image (ที่มี node_modules). **ทุก service ที่ใช้ package.json ร่วมกันต้องตั้งค่านี้ให้เหมือนกัน** เพื่อแชร์ base image ตัวเดียว (build ครั้งเดียวต่อ md5 ของ package.json) — service ถัดๆ ไปจะเช็คเจอแล้วข้าม build |
| `multiapp` | true ถ้าเป็น monorepo (`dist/apps/<appBuild>`) |
| `useEnv` | true = อบ `.env` เข้า release image |
| `port_publish` | พอร์ตบน host ที่ nginx ชี้มา |
| `port_app` | พอร์ตใน container (NestJS listen, เช่น 9999) |
| `replicas` | จำนวน task (>=2 ยิ่งลื่นช่วง rolling) |
| `network` | overlay network (สร้างให้อัตโนมัติ) |
| `volume` | ถ้าต้อง mount ใช้รูปแบบ `--mount type=bind,source=...,target=...` |
| `advertiseAddr` | IP สำหรับ swarm init กรณีเครื่องมีหลาย IP |
| `migration.is_run` | `"Y"` = รัน `knex migrate:latest` ใน container หลัง deploy converge (ดีฟอลต์ `"N"`) |
| `migration.db_user` / `db_pwd` | db user ที่มีสิทธิ์ `ALTER`/`CREATE TABLE` (คนละตัวกับ user ของ app) — ส่งเข้า container เป็น env `MIGRATION_DB_*` ตอน exec เท่านั้น ไม่ถูกอบเข้า image ส่วนชื่อ database ใช้ `RW_DB_NAME` จาก `.env` |

## คำสั่ง

```bash
nest-swarm-deploy start            # deploy (zero-downtime) + รัน migration ถ้า migration.is_run = Y
nest-swarm-deploy migrate          # รัน knex migrate:latest อย่างเดียว (ใช้รันซ้ำเมื่อ migration fail ตอน deploy)
nest-swarm-deploy status           # ดูสถานะ service/tasks
nest-swarm-deploy logs             # ดู log
nest-swarm-deploy rollback         # ย้อน image ไป release ก่อนหน้า (ไม่แตะ DB / ไม่ rollback migration)
nest-swarm-deploy restart          # force rolling restart (image เดิม)
nest-swarm-deploy scale <n>        # ปรับ replicas
nest-swarm-deploy clean            # ลบ release image เก่า (เก็บ 2 ล่าสุด)
nest-swarm-deploy remove           # ลบ service
```

## สิ่งที่ต้องมีในภาพ/แอป

- **HEALTHCHECK** ใน `DockerfileProduction` ยิงไป health endpoint จริง (ดีฟอลต์ `GET /health` → 200)
  - NestJS ทำง่ายด้วย `@nestjs/terminus` หรือ controller คืน 200 เฉยๆ
  - ถ้า health ไม่ผ่าน Swarm จะ **ไม่สลับ** และ rollback ให้ → ต้องมี endpoint นี้จริง
- `EXPOSE` / `CMD ["node","dist/main.js"]` ตรงกับ `port_app`
- **ถ้าใช้ `migration.is_run = Y`**: artifact ต้องมี `knexfile-deploy.js` + โฟลเดอร์ `migrations/*.js` (compiled) อยู่ใน dist
  — ฝั่ง app เป็นคนจัดให้ตอน build (เช่น Dockerfile ของ service-provider compile ด้วย tsc แล้ว copy เข้า `dist/apps/<app>/`)
  และ `knex` ต้องเป็น dependency (อยู่ใน node_modules ของ base image) เพราะรันผ่าน `node node_modules/knex/bin/cli.js`
- **ห้าม migration rollback/down เด็ดขาด**: tool รัน knex ได้แค่ `migrate:list` กับ `migrate:latest` (allowlist ใน `runKnex`)
  คำสั่งอื่น เช่น `migrate:rollback` / `migrate:down` ถูกปฏิเสธก่อนยิง → schema เดินหน้าอย่างเดียว
  - migration ต้องเขียนแบบ backward-compatible (expand ก่อน ค่อย contract ในรอบถัดไป) เพราะ `rollback` ย้อนแค่ image โค้ดเก่าต้องรันบน schema ใหม่ได้
  - ถ้า migration ผิด ให้แก้ด้วย migration ใหม่ (forward fix) หรือ restore จาก `db-predeploy` backup (`migration.is_db_backup = "Y"`)

## หมายเหตุ

- env ถูกอบเข้า release image ทุกครั้ง → แก้ `.env` แล้ว deploy ใหม่ได้เลย (zero-downtime เหมือนกัน)
- `replicas: 1` + `start-first` ก็ zero-downtime ได้ (ช่วงสลับจะมีชั่วคราว 2 task)
- container อื่นที่รัน `docker run` ปกติบนเครื่องเดียวกันไม่กระทบ — swarm กับ run อยู่ร่วมกันได้

## ความปลอดภัย & การปรับแต่ง (เพิ่มเติม)
- **health ตรงพอร์ตเสมอ**: HEALTHCHECK อ่าน `HEALTH_PORT`/`HEALTH_PATH` จาก env ที่ `service create` ส่งมาจาก `config.port_app` / `config.health_path` → ไม่ผูกค่า hardcode ใน Dockerfile
- **ปรับเวลา health ได้** (เผื่อ boot ช้า): `health_start_period` (ดีฟอลต์ 20s), `health_interval` (5s), `health_timeout` (3s), `health_retries` (5) ใน config.json
- **deploy ถือว่าสำเร็จก็ต่อเมื่อ converge จริง** — ถ้าไม่ converge จะขึ้น WARNING ให้ไปดู `status`/`logs` (ไม่รายงาน SUCCESS หลอกๆ)
- **คำสั่งทุกอย่างตัดสินจาก exit code** (ไม่เดาจากคำว่า "error" ใน stderr) ลด false-fail ตอน build/npm ที่ log ลง stderr
- **config ถูก validate ก่อน deploy** (ชื่อ/พอร์ต/replicas) กัน shell injection จากค่าใน config
- ⚠️ **`.env` ถูกอบเข้า image layer**: secret จะอยู่ใน image บน host (single-node ไม่ push registry จึงรับได้ระดับหนึ่ง) `clean` เก็บ image แค่ 2 ตัวล่าสุด (ปัจจุบัน + เผื่อ rollback) เพื่อลด exposure ของ secret เก่า — ถ้าต้องการแน่นกว่านี้ใช้ `docker secret`/`config` แทนการ COPY .env

## ต่อกับ service ภายนอกที่อยู่ bridge เดิม (redis / nats / postgres)
swarm service ต่อ **bridge ไม่ได้** ต้องเป็น **overlay** เท่านั้น วิธีที่ tool จัดการให้:

1. ตั้ง `network` เป็นชื่อ overlay (เช่น `shared-overlay`) — tool สร้าง overlay attachable ให้ถ้ายังไม่มี
   - ถ้าชื่อนี้ดันเป็น **bridge** อยู่แล้ว tool จะ **ขึ้น ERROR หยุดให้** (ไม่ปล่อยไป fail ตอน service create)
2. ใส่ชื่อ container ที่ต้องคุยด้วยใน `attach_containers`:
   ```json
   "network": "shared-overlay",
   "attach_containers": ["nats", "redis", "postgres18"]
   ```
   ตอน `start` tool จะ `docker network connect shared-overlay <each>` ให้แบบ **idempotent + live (ไม่ restart container)**
3. ใน `.env` ของ app เรียกผ่าน **ชื่อ container + container port** (ไม่ใช่ host port ที่ map ออก 127.0.0.1):
   ```bash
   NATS_URL=nats://nats:4222
   REDIS_HOST=redis        # 6379 (container port) ไม่ใช่ host port
   DB_HOST=postgres18      # 5432
   ```

⚠️ ถ้า container ภายนอกถูก **recreate** มันจะหลุดจาก overlay → ใส่ `--network shared-overlay` ในคำสั่ง run ถาวรของมันด้วย หรือสั่ง `start` ใหม่ (tool จะ connect ให้อีกครั้ง)
