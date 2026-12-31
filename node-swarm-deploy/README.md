# node-swarm-deploy

Deploy plain **Node.js** แบบ **zero-downtime** ผ่าน **Docker Swarm** (single-node ก็ได้)
แนวเดียวกับ `nest-swarm-deploy` ต่างกันแค่ artifact เป็นโฟลเดอร์ **`src/`** ดิบๆ (ไม่ compile)

## Flow

```
1. base image จาก package.json (มี node_modules) — rebuild เฉพาะตอน package.json เปลี่ยน
2. (client) tar โฟลเดอร์ src -> src.tar.gz -> ส่งขึ้น server   (plain node ไม่ต้อง build)
3. (server) แตก src
4. (server) build release image บางๆ:  FROM base + COPY src   (เร็ว เพราะ reuse node_modules)
5. (server) docker service create/update -> Swarm rolling zero-downtime
```

## ต่างจาก node-deploy-smart เดิม
| | node-deploy-smart (เดิม) | node-swarm-deploy (ใหม่) |
|---|---|---|
| รันโค้ดใหม่ | `docker cp src` เข้า container เดิม + `pm2 restart 0` | build release image (base+src) + `docker service update` |
| process manager | pm2 ใน container | `node src/...` เป็น PID 1 (swarm จัดการ blue/green) |
| downtime | มี (ช่วง pm2 restart) | **ไม่มี** (start-first + health gate) |

## ตั้งค่าครั้งเดียวบน server
```bash
docker swarm init          # หลาย IP: --advertise-addr <app_ip> (ตั้ง advertiseAddr ใน config ได้)
```
> ครั้งแรกที่สั่ง `start` tool จะ swarm init + สร้าง network + service create ให้เอง

## config.json
| key | ความหมาย |
|---|---|
| `appName`/`serviceName` | ชื่อ app / swarm service |
| `basename` | ชื่อ base image (มี node_modules) |
| `useEnv` | true = อบ `.env` เข้า release image |
| `port_publish` | พอร์ตบน host ที่ nginx ชี้มา |
| `port_app` | พอร์ตที่ app listen (เช่น 9999) |
| `replicas` | จำนวน task |
| `packageJsonPath` | ดีฟอลต์ `../../package.json` |

## คำสั่ง
```bash
node-swarm-deploy start | status | logs | rollback | restart | scale <n> | clean | remove
```

## สิ่งที่ต้องปรับ
- **entry point** ใน `DockerfileProduction` (`CMD ["node","src/index.js"]`) ให้ตรงกับ app จริง เช่น `src/main.js`
- **HEALTHCHECK** ดีฟอลต์ยิง `GET /health` พอร์ต 9999
  - ถ้า app ไม่ใช่ HTTP (microservice TCP/queue) → เปลี่ยนเป็นเช็ค process/port หรือเอา HEALTHCHECK ออก
    (ถ้าไม่มี HEALTHCHECK swarm จะถือว่า task พร้อมเมื่อ running — rolling ได้แต่ gate ไม่แน่นเท่า)
- โครงสร้าง path: build ใช้ `cd .. && tar ... src` (src อยู่ระดับ ..), `packageJsonPath` ชี้ `../../package.json` — ปรับให้ตรงโปรเจกต์จริง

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
