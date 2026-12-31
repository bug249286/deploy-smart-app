# nuxt-swarm-deploy

Deploy Nuxt 3 แบบ **zero-downtime** ผ่าน **Docker Swarm** (single-node ก็ได้)
แนวเดียวกับ `nest-swarm-deploy` ต่างกันแค่ artifact เป็น **`.output/`** และ start ด้วย `node .output/server/index.mjs` (port 3000)

## Flow

```
1. base image (บางมาก — Nuxt .output bundle deps มาในตัว ไม่ต้อง npm ci)
2. build .output ฝั่ง client ผ่าน docker -> output.tar.gz -> ส่งขึ้น server
3. (server) แตก .output
4. (server) build release image บางๆ:  FROM base + COPY .output   (เร็วมาก)
5. (server) docker service create/update -> Swarm rolling zero-downtime
```

## ทำไม zero-downtime ได้
- topology: **nginx อยู่คนละเครื่อง ชี้มาที่ `app_ip:PORT` คงที่**
- Swarm routing mesh ผูก `port_publish` ไว้ตลอด → **nginx ไม่ต้องแก้อะไร**
- `--update-order start-first` + `HEALTHCHECK` ในภาพ → ขึ้น task ใหม่ healthy ก่อน แล้วค่อย drain เก่า + auto rollback

## ตั้งค่าครั้งเดียวบน server
```bash
docker swarm init          # หลาย IP: --advertise-addr <app_ip> (ตั้ง advertiseAddr ใน config ได้)
```
> ครั้งแรกที่สั่ง `start` tool จะ swarm init + สร้าง network + service create ให้เอง

## config.json
| key | ความหมาย |
|---|---|
| `appName`/`serviceName`/`basename` | ชื่อ app / service / base image |
| `useEnv` | true = อบ `.env` เข้า release image |
| `port_publish` | พอร์ตบน host ที่ nginx ชี้มา (เช่น 23001) |
| `port_app` | พอร์ตใน container (Nuxt = 3000) |
| `replicas` | จำนวน task |
| `network` | overlay network (สร้างให้อัตโนมัติ) |
| `user` | เช่น `1000:1000` |
| `packageJsonPath` | ดีฟอลต์ `../package.json` |
| `platform` | cpu ของ server ที่ใช้ build `.output` ดีฟอลต์ `linux/amd64` (server arm64 ใส่ `linux/arm64`) |
| `docker_build` | build ด้วย Dockerfile ที่โปรเจกต์มีเอง เช่น `{ "dockerfile": "Dockerfile.deploy" }` (`true` = ชื่อนี้) — ต้องมี stage `output` ที่วาง `/.output` · ไม่ใส่ = ใช้ `Dockerfile` หรือให้ tool สร้างให้แบบเดิม |
| `nodeVersion` | บังคับรุ่น Node ตอน build (ไม่ใส่ = ใช้ `FROM node:<tag>` ของ `DockerfileProduction` ใน deploy folder) |

## คำสั่ง
```bash
nuxt-swarm-deploy start | status | logs | rollback | restart | scale <n> | clean | remove
```

## build `.output` บนเครื่องที่สั่ง deploy
- build ใน docker **`--platform linux/amd64`** เสมอ (หรือ `config.platform`) — Mac Apple Silicon ไม่ระบุจะได้ binary ของ arm64
  (Nitro คัดลอก `node_modules` ที่มี native binding เข้า `.output` แล้วรันบน server x86_64 ไม่ได้)
- app ไม่มี `Dockerfile` → tool สร้างชั่วคราวด้วย Node รุ่นเดียวกับ runtime (`FROM node:<tag>` ของ `DockerfileProduction`)
- `.env` ของ deploy folder ส่งเป็น **build secret** (`--secret id=dotenv`) — Dockerfile ต้องมี
  `RUN --mount=type=secret,id=dotenv,target=/app/.env,required=false npm run build` และ `.dockerignore` ต้องมี `.env` / `.env.*`
  (ไม่ค้างใน layer ของ image build) · Dockerfile แบบเก่าที่ไม่มี `id=dotenv` → tool เอา `.env` ไปทับที่ root ของ app ชั่วคราวเหมือนเดิม
- ใช้ secret → `--no-cache` (cache ของ docker ไม่นับเนื้อหา secret) · cache ของ npm ยังใช้ต่อผ่าน `--mount=type=cache`

## หมายเหตุ
- **HEALTHCHECK** ดีฟอลต์ยิง `GET /` (Nuxt SSR คืน 200) — ถ้ามี route เบาๆ เช่น `/api/health` แก้ใน `DockerfileProduction` จะดีกว่า
- env อบเข้า release image ทุกครั้ง (Nuxt production อ่าน env จาก process.env — ถ้า app โหลด `.env` เองตอน start จะได้ค่าใหม่ครบ)
- `replicas: 1` + `start-first` ก็ zero-downtime ได้ (ช่วงสลับมีชั่วคราว 2 task)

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
