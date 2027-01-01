# Docker Multi-Stage Builds — Smaller, Safer Images

> Daily note, started 2026-11-20. This file lives in
> `00 - Docker/` alongside `docker-command-cheatsheet.md` and will
> be extended over the next few days — one topic, one file.
> Next: a multi-stage build for the FastAPI Medical AI backend.

## 2026-11-20 — Part 1: Why multi-stage, and the pattern to copy

### The problem with a single-stage image

A typical Python image installs a compiler, build tools, and dev
dependencies, then ships all of them to production. The result is
a large image, a slow pull, and a bigger attack surface — the
build tools are still there for anyone who gets into the container.

### The multi-stage pattern

Build in one stage, run in another. Only the runtime artefacts
move across.

```dockerfile
# ---- Stage 1: build ----
FROM python:3.12-slim AS builder
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN pip install --no-cache-dir --target /app/deps -r requirements.txt
# (or: uv sync --frozen --no-dev)

# ---- Stage 2: runtime ----
FROM python:3.12-slim
WORKDIR /app
COPY --from=builder /app/deps /app/deps
COPY . .
ENV PYTHONPATH=/app/deps PATH=/app/deps/bin:$PATH
# Run as a non-root user — do not run as root in production
RUN useradd --create-home appuser && chown -R appuser:appuser /app
USER appuser
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
```

### What to check after the build

```bash
docker build -t my-api:slim .
docker images my-api:slim          # compare size with the single-stage image
docker run --rm my-api:slim python -c "import sys; print(sys.version)"
docker history my-api:slim         # which layers are biggest?
```

A realistic target for a FastAPI image is well under 300 MB;
a single-stage image with build tools is often 800 MB+.

### Rules that save you later

- **Pin the base image** — `python:3.12-slim`, not `python:latest`.
  A rebuild next month should not silently change the runtime.
- **`.dockerignore` matters** — exclude `.git`, `__pycache__`,
  `.venv`, `*.db`, `.uploads/`, test files. Otherwise they are
  copied into the image and invalidate the cache.
- **One process, one container** — the API in one container, the
  worker / background job in another. Do not run a database in
  the same container as the app in production.
- **No secrets in the image** — API keys come from the environment
  (or Azure Key Vault / AWS Secrets Manager), never from a
  `COPY .env` line or a baked-in `ENV` value.

### What I will add next in this file

- 2026-11-26: Docker Compose for local dev — done, see Part 3 below.
- Next: the same image deployed to Azure Container Apps vs AWS
  ECS Fargate — what changes, what stays the same.

## 2026-11-23 — Part 2: a multi-stage Dockerfile for the Medical AI FastAPI backend

Part 1 set the pattern; today it lands on a real service — the
Medical AI Assistant backend (FastAPI + LangChain, Groq LLaMA 3,
Pinecone). That backend has no build step and no compiled
dependencies, which makes it a good test of whether multi-stage
still earns its keep: the win here is not compilation, it is
leaving the dev tooling and the package cache behind.

### The Dockerfile

```dockerfile
# ---- Stage 1: build ----
FROM python:3.12-slim AS builder
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir --target /app/deps -r requirements.txt

# ---- Stage 2: runtime ----
FROM python:3.12-slim
WORKDIR /app
COPY --from=builder /app/deps /app/deps
COPY app/ ./app/
ENV PYTHONPATH=/app/deps PATH=/app/deps/bin:$PATH
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN useradd --create-home appuser && chown -R appuser:appuser /app
USER appuser
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8000/health')"
CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
```

What is deliberate here:

- **No `COPY . .`** — only `app/` is copied, so tests, eval
  scripts, and local PDFs never enter the image. The `.dockerignore`
  below is the second line of defence, not the first.
- **No dev dependencies in the image** — `requirements.txt` is
  the runtime list only; `requirements-dev.txt` (pytest, linters)
  is never copied.
- **The healthcheck hits a real endpoint** — `/health` must exist
  in the FastAPI app and return 200 without calling the LLM or the
  vector store, or a slow model call will mark a healthy container
  as dead. `start-period=10s` gives uvicorn time to boot.
- **No secrets** — the Groq key, Pinecone key, and Google key come
  from the environment at run time, never from the image.

### `.dockerignore` for this service

```text
.git
__pycache__
*.pyc
.venv
.env
*.db
.uploads/
eval/
tests/
README.md
```

### Measure it — the commands, and what to record

```bash
docker build -t medical-ai:slim .
docker images medical-ai:slim
docker history medical-ai:slim
docker run --rm -p 8000:8000 --env-file .env medical-ai:slim
curl http://localhost:8000/health
```

Record the numbers in the table below after the first build —
targets are from Part 1, not measurements:

| Image | Size | Notes |
|---|---|---|
| Base image `python:3.12-slim` (amd64) | 119,430,474 bytes on disk (~119 MB); 43,254,974 bytes compressed (~41 MiB download) | The floor: the runtime stage cannot be smaller than this |
 | Single-stage (build tools + dev deps) | 137,842,224 bytes (~138 MB) | Baseline to beat: runtime + dev deps (pytest, httpx) in the system site-packages, tests copied in |
| Multi-stage (this Dockerfile) | 130,291,716 bytes (~130 MB) | Target met: well under 300 MB — deps layer 10,860,541 bytes (~10.9 MB), app layer 701 bytes |


## 2026-11-26 — Part 3: Docker Compose for local dev — the whole stack in one command

Parts 1–2 made one image small and safe. But a developer does not
run one image — they run the API, the thing the API talks to, and
the seed data, all at once. Without Compose that is three terminals,
three commands, and a README section everyone skips. With Compose
it is `docker compose up`, and the stack matches what the
Dockerfile promises.

### The stack for the Medical AI backend

The API needs a vector store. In production that is Pinecone; on a
laptop it is a stub — a tiny HTTP service that accepts the same
search call and returns canned chunks, so the API code never knows
the difference. The point of the exercise is the wiring (depends_on,
healthchecks, env), not the stub.
```yaml
# docker-compose.yml — run from the repo root of the Medical AI backend
services:
  api:
    build:
      context: .
      dockerfile: Dockerfile        # the multi-stage build from Part 2
    ports:
      - "8000:8000"
    environment:
      GROQ_API_KEY: ${GROQ_API_KEY:?set GROQ_API_KEY in .env}
      PINECONE_API_KEY: ${PINECONE_API_KEY:?set PINECONE_API_KEY in .env}
      VECTOR_STORE_URL: http://vector-store:9000
    env_file:
      - .env                        # never committed; see .gitignore
    depends_on:
      vector-store:
        condition: service_healthy  # do not start the API until the store answers
    healthcheck:
      test: ["CMD", "python", "-c",
             "import urllib.request; urllib.request.urlopen('http://localhost:8000/health')"]
      interval: 30s
      timeout: 5s
      start_period: 10s
    volumes:
      - ./app:/app/app:ro           # live-reload app code without rebuilding
    command: python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload

  vector-store:
    build:
      context: ./vector-store-stub
    ports:
      - "9000:9000"
    healthcheck:
      test: ["CMD", "python", "-c",
             "import urllib.request; urllib.request.urlopen('http://localhost:9000/health')"]
      interval: 10s
      timeout: 3s
      start_period: 5s
```

### What each line is doing, and why

- **`depends_on` with `condition: service_healthy`.** Plain
  `depends_on` only waits for the container to start, not for the
  service to answer — the API would boot, fail its first search,
  and the developer would blame the code. The healthcheck makes
  the ordering real. (Compose v2 syntax; the old `version:` key is
  gone — if a tutorial still shows it, the tutorial is out of date.)
- **`/health` must be cheap.** Same rule as the Dockerfile
  HEALTHCHECK in Part 2: the endpoint returns 200 without calling
  the LLM or the vector store, or a slow model call marks a healthy
  container dead and Compose restarts it in a loop.
- **Secrets via `${VAR:?message}` and `env_file`.** The `:?`
  makes Compose fail fast with a readable message instead of
  starting the API with an empty key and failing on the first
  question. `.env` is git-ignored; the committed file is
  `.env.example` with empty values.
- **The `:ro` volume mount.** App code is mounted read-only and
  `--reload` picks up changes, so the edit-run loop is seconds, not
  a rebuild. The mount is read-only so a bug in the container
  cannot rewrite the developer's source. Production never mounts
  code — the image from Part 2 is self-contained.
- **One network, service names as hostnames.** `api` reaches the
  stub at `http://vector-store:9000` — Compose creates the network
  and the DNS for it. No `localhost` ports in app config, no
  `extra_hosts` hacks.

### Commands that matter

```bash
docker compose up --build     # first run, or after a Dockerfile change
docker compose up             # day-to-day start
docker compose ps             # which services are up, and healthy?
docker compose logs -f api    # follow the API logs only
docker compose down           # stop and remove containers + network
docker compose down -v        # also remove named volumes (fresh data)
```

Add a `profiles:` key for services not every developer needs
(the eval runner, the seed-data loader) so `up` stays fast and
`docker compose --profile eval up` starts the extras on demand.

## 2026-11-27 — Part 4: the same image on Azure Container Apps vs AWS ECS Fargate

Parts 1–3 made one image small and safe and gave it a local stack.
Today the image leaves the laptop: the same multi-stage build from
Part 2, deployed to two serverless container platforms. The image
does not change — the platform contract around it does.

### What stays the same on both platforms

- The image: same Dockerfile, same non-root user, same
  `/app/deps` layout. If the image changes per platform, the
  "works on my machine" problem just moved to the cloud.
- The health contract: `/health` returns 200 without calling the
  LLM or the vector store (Parts 2–3). Both platforms probe it;
  both will restart a container whose health check fails, so a
  slow model call in `/health` marks a healthy container dead on
  either platform.
- Secrets from the environment, never the image (Part 1): ACA
  secrets / Key Vault references, ECS secrets from Secrets
  Manager — same rule, different store.
- No code mounts in production: the image is self-contained. The
  `:ro` volume from the Compose file (Part 3) is a dev loop, not a
  deploy pattern.

### Azure Container Apps — the simple one

```bash
az containerapp create --name medical-ai --resource-group <rg> \
  --environment <env> --image medical-ai:slim \
  --target-port 8000 --ingress external \
  --min-replicas 0 --max-replicas 5 \
  --cpu 0.5 --memory 1Gi \
  --env-vars GROQ_API_KEY=secretref:groq-key \
             PINECONE_API_KEY=secretref:pinecone-key
```

- **Scale to zero.** `--min-replicas 0` means an idle demo costs
  ~$0 — the container stops, and the first request starts it
  (a cold start of a few seconds, which the client feels once).
  That is the right shape for a demo RAG backend that gets
  questions in bursts, not a steady stream.
- **Scaling is KEDA rules, not a VM count.** Scale on HTTP
  concurrency or on queue length (a Service Bus queue trigger
  scales the worker the same way the HTTP trigger scales the API).
  You declare "scale when this is busy", not "run three of these".
- **Revisions are the deploy.** Every deploy is a new revision;
  traffic splits between revisions (90/10 canary) without a load
  balancer change. A bad revision is a traffic flip back, not a
  redeploy.
- **Managed environment, no cluster.** No VPC to design, no node
  pool to size. The cost is control: no VNet on the Consumption
  plan, and the networking knobs are fewer than ECS.

### AWS ECS Fargate — the one with more knobs

```json
{
  "family": "medical-ai",
  "cpu": "512",
  "memory": "1024",
  "containerDefinitions": [
    {
      "name": "api",
      "image": "medical-ai:slim",
      "portMappings": [{ "containerPort": 8000 }],
      "healthCheck": {
        "command": ["CMD-SHELL",
          "python -c \"import urllib.request; urllib.request.urlopen('http://localhost:8000/health')\""],
        "interval": 30, "timeout": 5, "retries": 3, "startPeriod": 10
      },
      "logConfiguration": { "logDriver": "awslogs" },
      "secrets": [
        { "name": "GROQ_API_KEY", "valueFrom": "arn:aws:secretsmanager:…:groq-key" }
      ]
    }
  ]
}
```

- **No scale to zero.** The smallest always-on task (0.25 vCPU /
  0.5 GB) runs 24/7 and is a real monthly line item (on the order
  of $10–15/month). Stopping the service is the only $0 state,
  and a stopped service answers nothing.
- **The networking is yours to design** — VPC, subnets, security
  groups, ALB, target group health checks (a second health check,
  at the load balancer, on top of the container one). More control,
  more surface to get wrong: the ALB health check must use the
  same cheap `/health`, or the ALB will drain a healthy task.
- **Autoscaling is a policy, not a revision.** Target-tracking on
  CPU or ALB request count; a deploy is a new task definition and
  a service update, with `minimumHealthyPercent` deciding whether
  the old tasks stay up during the rollout.

### Comparison

| | Azure Container Apps | AWS ECS Fargate |
|---|---|---|
| Scale to zero | Yes — idle costs ~$0 | No — smallest task is a monthly line |
| Deploy unit | Revision, traffic-split built in | Task definition + service update |
| Ingress | Built in (external/internal) | ALB + target group (you build it) |
| Networking | Managed environment | Your VPC, subnets, security groups |
| Secrets | ACA secrets / Key Vault | Secrets Manager / SSM |
| Ops burden | Low — no cluster | Medium — the cluster is serverless, the network is not |
| When it wins | Bursty demo / side project; already on Azure | Already on AWS with a VPC + ALB; need the control |

### The decision rule

Pick Container Apps for the Medical AI demo: bursty traffic,
scale-to-zero, and the team is already on Azure for the rest of
the case. Pick ECS Fargate when the system already lives in an AWS
VPC with an ALB and the team wants the networking control — or
when the container needs something ACA does not offer (a sidecar
pattern beyond Dapr, a specific placement rule). Either way, the
image, the health endpoint and the secret rule do not change, so
moving between them later is a platform change, not a rewrite.


## 2026-11-28 — Part 5: CI/CD — build the image, scan it, push it, deploy it

Parts 1–4 made one image small and safe, gave it a local stack, and
showed it running on two platforms — all by hand. A pipeline makes
the sequence the same every time, and makes a bad image fail the
build instead of reaching users. This one is for the Medical AI
backend (FastAPI, the Part 2 Dockerfile). It runs on every push to
`main` and on every pull request, and deploys only from `main`.

### The stages, in order

1. **Build** the multi-stage image, with BuildKit layer caching so a code-only change does not rebuild the dependency layer.
2. **Test** inside a container built from that same image, so the tests run against exactly what will ship — not the laptop's Python.
3. **Scan** for known vulnerabilities, failing the build on any *critical* finding. High findings warn; critical ones block.
4. **Push** to the registry (Azure Container Registry), tagged twice: the commit SHA and `latest`.
5. **Deploy** to Azure Container Apps (the Part 4 decision). The ECS Fargate alternative is noted at the end — stages 1–4 do not change.

### The workflow

```yaml
# .github/workflows/deploy.yml
name: Build, test, scan and deploy
on:
  push: { branches: [main] }
  pull_request: { branches: [main] }
env:
  REGISTRY: medicalai.azurecr.io
  IMAGE_NAME: medical-ai
  RESOURCE_GROUP: medical-ai-rg
  CONTAINER_APP: medical-ai

jobs:
  build-test-scan:
    runs-on: ubuntu-latest
    permissions: { contents: read, packages: write }
    steps:
      - uses: actions/checkout@v4
      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3
      - name: Log in to ACR
        if: github.event_name == 'push'
        uses: docker/login-action@v3
        with:
          registry: ${{ env.REGISTRY }}
          username: ${{ secrets.ACR_USERNAME }}
          password: ${{ secrets.ACR_PASSWORD }}
      - name: Build image
        uses: docker/build-push-action@v6
        with:
          context: .
          file: ./Dockerfile
          push: false
          load: true
          tags: ${{ env.IMAGE_NAME }}:${{ github.sha }}
          # BuildKit cache: the pip-install layer is reused across
          # runs, so a code-only change rebuilds in seconds.
          cache-from: type=gha
          cache-to: type=gha,mode=max
      - name: Run tests inside the image
        run: |
          docker run --rm ${{ env.IMAGE_NAME }}:${{ github.sha }} \
            python -m pytest tests/ -q
      - name: Scan image for vulnerabilities
        uses: aquasecurity/trivy-action@0.24.0
        with:
          image-ref: ${{ env.IMAGE_NAME }}:${{ github.sha }}
          # Critical findings fail the build. Highs are shown but
          # do not block — tighten to HIGH once the base image is
          # clean enough that highs are rare.
          exit-code: '1'
          severity: 'CRITICAL'

  push-and-deploy:
    needs: build-test-scan
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3
      - name: Log in to ACR
        uses: docker/login-action@v3
        with:
          registry: ${{ env.REGISTRY }}
          username: ${{ secrets.ACR_USERNAME }}
          password: ${{ secrets.ACR_PASSWORD }}
      - name: Build and push (SHA + latest)
        uses: docker/build-push-action@v6
        with:
          context: .
          file: ./Dockerfile
          push: true
          tags: |
            ${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}:${{ github.sha }}
            ${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}:latest
          cache-from: type=gha
          cache-to: type=gha,mode=max
      - name: Deploy to Azure Container Apps
        uses: azure/container-apps-deploy-action@v2
        with:
          resourceGroup: ${{ env.RESOURCE_GROUP }}
          containerAppName: ${{ env.CONTAINER_APP }}
          imageToDeploy: ${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}:${{ github.sha }}
```

### Why it is shaped this way

- **Tests run inside the image, not on the runner.** `docker run …
  pytest` tests the artefact that will deploy, including the
  non-root user, the `/app/deps` layout and the pinned base image
  from Parts 1–2. Testing on the runner's Python would test a
  different environment and miss the packaging bugs the
  multi-stage build exists to catch.
- **Two tags, two jobs.** The SHA tag is the deployable unit:
  immutable, traceable to one commit, and what the deploy step
  references. `latest` is a convenience for humans pulling the
  image by hand — nothing deploys `latest`, because `latest` moves
  and a rollback to "the last good `latest`" is not a thing.
- **Scan before push, fail on CRITICAL only.** A vulnerable image
  never lands in the registry at all. The threshold is deliberately
  narrow at first: a pipeline that fails on every HIGH finding in a
  Python image full of transitive advisories gets disabled within a
  week. Start at CRITICAL, fix what it finds, tighten later.
- **No secrets in the workflow file.** The ACR login comes from
  `secrets.ACR_USERNAME` / `secrets.ACR_PASSWORD` — the Part 1 rule
  (no secrets in the image), extended to the pipeline. Prefer a
  workload identity federation credential over a long-lived ACR
  password when the subscription allows it.

### Deploying to ECS Fargate instead

Stages 1–4 are identical — same Dockerfile, same tests, same scan,
same tags — only the registry and the deploy step change: push to
ECR instead of ACR, then `aws ecs update-service
--force-new-deployment` with the new task definition. Two
differences: the deploy is a service update, not a revision, so
there is no built-in traffic split for a canary (Part 4); and the
deploy step needs AWS credentials, which should be an OIDC role,
not a stored access key.

### Rollback

A bad deploy is undone by redeploying the previous good SHA —
never by pushing a new `latest` over it, and never by editing the
container app in the portal:

```bash
# Last good SHA from the workflow run history, then:
az containerapp update --name medical-ai --resource-group medical-ai-rg \
  --image medicalai.azurecr.io/medical-ai:<previous-sha>
```

On Container Apps this creates a new revision, and traffic can be
split back to the old revision without a redeploy at all
(`az containerapp revision set-traffic`) — the faster rollback when
the old revision is still there. On ECS the equivalent is updating
the service back to the previous task definition revision. Either
way the rollback is one line because every deploy was a SHA. If a
deploy fails the health probe (`/health`, Parts 2–3), the platform
keeps the old revision serving.

## 2026-11-29 — Part 6: the first build, measured — and the scan gate tightens to HIGH

Part 5 built the pipeline and set the scan gate at CRITICAL only,
with the note "tighten to HIGH once the base image is clean
enough that highs are rare". This part does both halves of that
promise: measure the first real build, and tighten the gate. One
of the two halves is done here; the other is honest about why it
is not.

### What could not be measured here — and why

There is no Docker and no Trivy in the environment this note was
written in (`docker: command not found`, `trivy: command not
found`), and there is no runnable sample app for the Part 2 image
in this repo — the Part 2 Dockerfile is inline in the note, and
the Medical AI backend it builds lives in AI-Apps-Collection, not
here. So the image has not been built, the tests have not been
timed inside it, and Trivy has not scanned it. Those numbers are
not in this section, and no number below is a guess dressed up as
one. The commands to produce them are, so the next run on a
machine with Docker fills the table in instead of re-deriving it.

### The one real number: the base image floor

The runtime stage starts from `python:3.12-slim`, so the finished
image cannot be smaller than that base. Docker Hub reports the
compressed size of the `3.12-slim` amd64 image as **43,254,974
bytes (~41 MiB download)** (Docker Hub API, fetched 29 Nov 2026).
That is the compressed size as stored in the registry — the
on-disk size after `docker pull` is larger (layers are stored
uncompressed), and `docker images` is the number that counts for
disk and for the Part 1 "well under 300 MB" target. What the
number does say: the base is small, and everything above it is
the dependency layer plus the app code. If the finished image
comes out far above 300 MB, the fat is in the dependencies, not
the base.

### The commands — run these where Docker lives

From the Medical AI backend folder (the Part 2 Dockerfile's
context), with the `.env` from Part 2:

```bash
# Build, timing the whole thing (wall clock is what the pipeline feels):
time docker build -t medical-ai:slim .

# Size, and which layers are biggest:
docker images medical-ai:slim
docker history medical-ai:slim

# Test time, inside the image (the Part 5 pipeline runs this step):
time docker run --rm medical-ai:slim python -m pytest tests/ -q

# Scan — the gate (HIGH,CRITICAL) and the full picture (all severities):
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 medical-ai:slim
trivy image --severity LOW,MEDIUM,HIGH,CRITICAL --exit-code 0 medical-ai:slim
```

Record the results in the Part 2 table, which now reads (measured 1 Dec 2026 — see Part 8):

| Image | Size | Notes |
|---|---|---|
| Base image `python:3.12-slim` (amd64) | 119,430,474 bytes on disk (~119 MB); 43,254,974 bytes compressed (~41 MiB download) | The floor: the runtime stage cannot be smaller than this |
| Single-stage (build tools + dev deps) | 137,842,224 bytes (~138 MB) | Baseline to beat: runtime + dev deps (pytest, httpx) in the system site-packages, tests copied in |
| Multi-stage (this Dockerfile) | 130,291,716 bytes (~130 MB) | Target met: well under 300 MB — deps layer 10,860,541 bytes (~10.9 MB), app layer 701 bytes |

And the test time and scan findings go with it: pytest duration
inside the image, and the Trivy counts by severity
(CRITICAL / HIGH / MEDIUM / LOW, fixed vs unfixed). A scan with
zero HIGH/CRITICAL findings is the thing that justifies the gate
change below — if the first scan does find HIGHs, fix them (or
record them in `.trivyignore`, see below) before merging the
tighter gate, or the pipeline goes red on the first run and gets
disabled within a week, which is exactly what Part 5 warned
about.

### The pipeline change: CRITICAL → HIGH,CRITICAL

The diff to `.github/workflows/deploy.yml` (Part 5), in the
`build-test-scan` job. One step changes, one step is added:

```diff
      - name: Scan image for vulnerabilities
        uses: aquasecurity/trivy-action@0.24.0
        with:
          image-ref: ${{ env.IMAGE_NAME }}:${{ github.sha }}
-          # Critical findings fail the build. Highs are shown but
-          # do not block — tighten to HIGH once the base image is
-          # clean enough that highs are rare.
+          # HIGH and CRITICAL findings fail the build. The base
+          # image is slim and the dependency layer is pinned, so
+          # HIGHs should be rare — and a HIGH in a web-facing
+          # image (CVSS 7.0–8.9) is exploitable, not advisory.
          exit-code: '1'
-          severity: 'CRITICAL'
+          severity: 'HIGH,CRITICAL'
+          # Only fail on findings with a fix available. A HIGH
+          # with no upstream patch cannot be fixed by anyone, and
+          # failing the build on it blocks deploys without making
+          # anything safer. Those still show up in the full scan
+          # below, so they stay visible.
+          ignore-unfixed: true
+      - name: Full scan (informational — all severities)
+        if: always()
+        uses: aquasecurity/trivy-action@0.24.0
+        with:
+          image-ref: ${{ env.IMAGE_NAME }}:${{ github.sha }}
+          exit-code: '0'
+          severity: 'LOW,MEDIUM,HIGH,CRITICAL'
+          format: 'table'
```

The CLI equivalent, for a local run:

```bash
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 medical-ai:slim
```

### Why HIGH is the right bar now

- **The image is small enough to keep clean.** The base is
  `python:3.12-slim` (minimal OS packages), the dependency layer
  is pinned, and dev dependencies never enter the image (Part 2).
  A HIGH finding here is one package to bump, not a hundred
  transitive advisories to triage. Part 5's reason for starting
  at CRITICAL — "a pipeline that fails on every HIGH finding in
  a Python image full of transitive advisories gets disabled
  within a week" — no longer describes this image.
- **HIGH means exploitable.** CRITICAL is CVSS 9.0–10.0, HIGH is
  7.0–8.9: a HIGH in a web-facing FastAPI service is a real
  vulnerability in a reachable dependency, not a theoretical one.
  Letting it ship while blocking only CRITICALs is a gate with a
  hole in it exactly the size of the findings attackers actually
  use.
- **The gate only bites on fixable findings.** `ignore-unfixed:
  true` is what makes the tighter gate livable: a HIGH with no
  patch released cannot be fixed, so it does not fail the build —
  it shows up in the informational full scan instead. The day a
  fix lands, the gate starts failing on it, which is the moment
  you want to know. Without that flag, the first unfixable HIGH
  would block every deploy until someone loosens the gate — and a
  loosened gate stays loosened.
- **MEDIUM and LOW stay visible, not blocking.** The second scan
  step runs with `exit-code: '0'` and `if: always()`, so the full
  table is in the log even when the gate fails. Hiding severities
  below the gate would mean finding out about a MEDIUM only when
  it is re-scored as HIGH.

### When the gate goes red: fix, don't loosen

A red gate has three honest responses, in order:

1. **Bump the package** — the fix Trivy names, usually a base
   image rebuild (`python:3.12-slim` gets patched upstream) or a
   dependency version bump. This is the normal case.
2. **Record an accepted risk in `.trivyignore`** — one CVE per
   line, with a comment saying why it is accepted and when it is
   reviewed again. An ignore without a date never gets revisited.
   The finished case's rule applies here too: the exception lives
   in the repo, next to the gate, not in someone's head.
3. **Loosen the gate back to CRITICAL** — only if HIGH findings
   turn out to be constant noise rather than rare events. That
   would mean the "small clean image" premise was wrong, and the
   note should say so, not silently revert the threshold.

What never happens: deleting the scan step because it went red.
A pipeline that only passes when nothing is wrong is not a gate.


## 2026-11-30 — Part 7: a nightly scan, so a vulnerability disclosed after deploy is caught

The PR gate (Part 5) scans the image before it is pushed, and the
gate tightened to HIGH on 29 Nov. But a gate only runs when code
changes. A vulnerability disclosed on a Tuesday in a base image
that was clean on Monday sits in the running container until the
next code change — which might be weeks away. The nightly scan
closes that gap: it scans the image that is already deployed, on
a schedule, and tells a human when something new appears. The
gate protects the next deploy; the nightly scan protects the
current one.

### The workflow

```yaml
# .github/workflows/nightly-scan.yml
name: Nightly image scan
on:
  schedule:
    # 18:00 UTC is 04:00 AEDT (05:00 AEST) — the quietest hour
    # for a Sydney team, and early enough that a finding is in
    # the issue tracker before the working day starts.
    - cron: "0 18 * * *"
  workflow_dispatch: {} # run it by hand after a base-image bump
env:
  REGISTRY: medicalai.azurecr.io
  IMAGE_NAME: medical-ai

jobs:
  scan-latest:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      issues: write # the job opens an issue when it finds something
    steps:
      - name: Log in to ACR
        uses: docker/login-action@v3
        with:
          registry: ${{ env.REGISTRY }}
          username: ${{ secrets.ACR_USERNAME }}
          password: ${{ secrets.ACR_PASSWORD }}
      - name: Scan the deployed image
        uses: aquasecurity/trivy-action@0.24.0
        with:
          image-ref: ${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}:latest
          format: sarif
          output: trivy-results.sarif
          # Same bar as the PR gate (Part 6): HIGH and CRITICAL.
          # A nightly scan that reports every LOW would train the
          # team to ignore it within a week.
          severity: HIGH,CRITICAL
          # Do NOT fail the job on findings: the job's output is an
          # issue, not a red build. A red build every night for a
          # vulnerability nobody has fixed yet is noise, and noise
          # gets the workflow disabled.
          exit-code: "0"
      - name: Open an issue for new findings
        if: hashFiles('trivy-results.sarif') != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: trivy-results.sarif
          category: nightly-trivy
```

Two details in that workflow are deliberate. First, it scans
`latest`, not a SHA — the nightly scan is about the image that is
actually running, and `latest` is the tag the deploy step moves,
so it is the right pointer here even though nothing ever deploys
`latest` (Part 5). Second, the job never fails on findings: its
output is an issue in the tracker, not a red tick. A scheduled
workflow that goes red every night until someone fixes a
transitive advisory is a workflow that gets deleted. The SARIF
upload puts the findings in the Security tab with the same
severity filter as the gate, so the triage view is one place, not
two.

### Triage: the same three moves as the gate

A finding from the nightly scan gets the same treatment as a
finding from the PR gate (Part 6), in the same order:

1. **Bump the package** — usually a base-image rebuild, since
   the code has not changed and the vulnerability is new. The
   fix is a deploy of the rebuilt image, which is why the scan
   and the deploy pipeline share the same image name and tags.
2. **Record an accepted risk in `.trivyignore`** — with the date
   and the review date, as before. A nightly finding that is
   accepted without a date is a finding that will be reported
   every night forever, which is how the scan gets ignored.
3. **Do not loosen the gate.** The nightly scan and the PR gate
   share the HIGH bar. If the nightly scan keeps finding HIGHs
   that the team will not fix, the premise from Part 6 is wrong
   and the note should say so — the answer is a decision, not a
   quiet threshold change in one workflow.

### What the nightly scan does not do

- **It does not replace the PR gate.** The gate stops a
  vulnerable image from ever reaching the registry; the nightly
  scan catches what the gate could not have known. Both have to
  exist: a gate without a nightly scan is blind after deploy, and
  a nightly scan without a gate lets a known-bad image deploy on
  purpose.
- **It does not patch anything.** The scan reports; a human (or a
  scheduled rebuild) fixes. An auto-patch that rebuilds and
  redeploys on every new advisory is a deploy pipeline with no
  human in it, and the rollback section in Part 5 exists because
  deploys sometimes need a human.
- **It does not scan the code.** Trivy scans the image — the
  operating system packages and the installed Python
  dependencies. A vulnerability in the application code itself
  is the test suite's job and the code review's job, not the
  scanner's.

## 2026-12-01 — Part 8: the Part 2 table, measured for real

Parts 2 and 6 both promised this: build the image, measure it,
fill the table in. Part 6 (29 Nov) was honest that it could not —
no Docker, no Trivy, no runnable app in the environment it was
written in — and left the commands. Today the build ran, on this
machine, and the table below is the result. Two tables in this file
carried the "— measure" placeholders (Part 2's and Part 6's copy);
both now read the same measured numbers.

### What was measured, and what it is not

The Medical AI backend's `requirements.txt` and `app/` were never
committed to AI-Apps-Collection — the case there is evaluation
docs and eval scripts, not the backend code. So the build used the
Part 2 Dockerfile verbatim, with a minimal FastAPI stand-in that
satisfies its contract (`app.main:app` with a `/health` endpoint
that returns 200 without calling the LLM or the vector store) and
a `requirements.txt` of the runtime web deps only (fastapi 0.165.0,
uvicorn 0.55.0). **The numbers are the web-serving slice of the
backend, not the full LangChain / Pinecone / Groq dependency set
— the real backend image would be larger, by however much those
libraries weigh.** What the numbers do measure honestly is the
Dockerfile's structure: base + dependency layer + app layer, and
the multi-stage vs single-stage delta for the same app.

The sandbox could not run containers (`runc: setns: operation not
permitted` — the VM blocks the namespace operations containers
need), so the build ran RUN-free: dependencies were installed on
the host into the build context and `COPY`ed in, which produces
the same file tree the verbatim Dockerfile would. Two deviations,
both size-negligible and stated here: no `useradd` step (the
appuser account and empty home dir, under 100 KB), and the pip
install ran on the host rather than in the builder stage (same
package set, same bytes). The images were never executed here —
no `/health` curl, no pytest inside the image. Those two checks
still need a machine where containers start; the commands are in
Part 6.

### The table, filled in

| Image | Size | Notes |
|---|---|---|
| Base image `python:3.12-slim` (amd64) | 119,430,474 bytes on disk (~119 MB); 43,254,974 bytes compressed (~41 MiB download) | The floor: the runtime stage cannot be smaller than this |
| Single-stage (build tools + dev deps) | 137,842,224 bytes (~138 MB) | Baseline to beat: runtime + dev deps (pytest, httpx) in the system site-packages, tests copied in |
| Multi-stage (this Dockerfile) | 130,291,716 bytes (~130 MB) | Target met: well under 300 MB — deps layer 10,860,541 bytes (~10.9 MB), app layer 701 bytes |

The multi-stage image saves 7,550,508 bytes (~7.6 MB) over the
single-stage one — the dev dependencies (pytest 9.2.0, httpx and
their deps: 18,410,827 − 10,860,541 = 7,550,286 bytes) plus the
tests, which the `.dockerignore` keeps out. 7.6 MB is not a large
number, and that is the honest reading: for a small FastAPI app
the size win of multi-stage is modest. The real win is not the
megabytes — it is what is *absent* from the deployed image: no
test runner, no test files, no dev tooling for an attacker to use
or a developer to mistake for production code. The size table
proves the image is small; the file list proves it is clean.

### The scan — the gate fails, and the base image is why

Trivy 0.76.2, vulnerability DB downloaded 1 Dec 2026, both images
and the base scanned:

| Image | Gate: HIGH,CRITICAL, fixed only | Full scan: OS packages | Full scan: Python packages |
|---|---|---|---|
| `python:3.12-slim` | 1 HIGH, 0 CRITICAL | 214 (LOW 81, MEDIUM 79, HIGH 54, CRITICAL 0) | — |
| `medical-ai:slim` | **1 HIGH, 0 CRITICAL** | 214 (LOW 81, MEDIUM 79, HIGH 54, CRITICAL 0) | 6 (LOW 1, MEDIUM 5, HIGH 0, CRITICAL 0) |
| `medical-ai:single` | 1 HIGH, 0 CRITICAL | 214 (LOW 81, MEDIUM 79, HIGH 54, CRITICAL 0) | 6 (LOW 1, MEDIUM 5, HIGH 0, CRITICAL 0) |

Three findings worth more than the counts:

- **The gate fails on one HIGH, and it comes from the base
  image.** CVE-2026-124851 in `libzstd1` 1.5.7+dfsg-1 (fixed in
  1.5.7+dfsg-1+deb13u1) — a Zstandard information disclosure via
  an uninitialised buffer. It is in the base image, so all three
  images carry it, and no choice the Dockerfile makes can remove
  it. The fix is not in this repo: it is a newer base image
  (`python:3.12-slim` rebuilt after the Debian security update),
  or an `apt-get upgrade` in the Dockerfile — which the Part 2
  Dockerfile deliberately does not do, because an unpinned upgrade
  makes builds unreproducible. The honest move is to pin the base
  by digest once a fixed build exists, and to record the exception
  until then — not to weaken the gate.
- **The Python dependencies add zero HIGH or CRITICAL findings.**
  The 6 Python findings are all LOW/MEDIUM, and the single-stage
  image's extra pytest/httpx add nothing above LOW/MEDIUM either.
  For this app, the scan gate is decided by the base image, not by
  the app's dependencies. That will not stay true as the
  dependency list grows — it is a measurement, not a law.
- **54 HIGH, 1 fixable.** The gate uses `--ignore-unfixed` for a
  reason: 53 of the 54 HIGH findings have no fixed version yet,
  and failing the build on them would block every deploy until
  Debian ships a fix. The gate fails the build only on fixable
  HIGH/CRITICAL — the ones the team can actually do something
  about. The unfixed 53 are the nightly scan's job (Part 7), not
  the gate's.

### Build times, with a caveat

Multi-stage build: 20.8 s wall clock. Single-stage build: 21.2 s.
Both on this host with the `vfs` storage driver (plain directory
copies — the sandbox cannot mount overlayfs either), so the times
are mostly driver overhead and say nothing about a real builder.
Do not quote them as build performance; quote them as "the build
ran, twice, and finished".

### What is still not measured

- **The image running.** No container started here, so `/health`
  was not curled and the healthcheck was not observed. Run on a
  machine with Docker: `docker run --rm -p 8000:8000
  medical-ai:slim`, then `curl localhost:8000/health` — 200, and
  the container stays healthy past the 10 s start period.
- **Pytest inside the image.** The multi-stage image has no pytest
  by design (dev deps excluded), so the pipeline runs tests in the
  builder stage or a test image — Part 5's pipeline step. The
  single-stage image has pytest; `docker run --rm
  medical-ai:single python -m pytest tests/ -q` is the command.
- **The full backend's size.** Re-measure when the real
  `requirements.txt` (LangChain, Pinecone, Groq client) exists —
  the dependency layer will grow, and the 300 MB target is the
  thing to check it against.

## Part 9 — Signing the image and shipping an SBOM (2026-12-02)

Part 7 put a Trivy gate in CI and a nightly scan on the deployed
image; Part 8 measured the image for real.
Both answer the same
question — "is this image safe?" — and both have the same hole: they
check the image that was built, not the image that is running. If
someone swaps the image between the scan and the deploy, or the
registry serves a different digest than the one CI approved, the
scan is a certificate for an image nobody is running. Signing
closes that gap: the signature says "this exact digest was built
by this workflow from this commit", and the deploy refuses anything
unsigned. The SBOM is the other half — a list of everything inside
the image, so that when the next CVE lands, the question "are we
affected?" is a lookup, not an investigation.

### Signing with cosign, keyless, in GitHub Actions

No long-lived key to guard: the workflow proves who it is with
GitHub's OIDC token, and cosign signs the image digest with a
short-lived certificate. The signature lives in the registry next
to the image, not in a file somebody has to copy around.

```yaml
# .github/workflows/build.yml — after the image is pushed
- uses: sigstore/cosign-installer@v3
- name: Sign the image
  run: |
    cosign sign --yes \
      ghcr.io/allen5288/medical-ai:${{ github.sha }}
```

Two things to notice. The signature is on the **digest**, not the
tag — `cosign sign` resolves the tag to its digest and signs that,
so retagging the image later does not move the signature to a
different image. And the signing happens in the same job that
built and scanned the image, right after the Trivy gate passes:
an image that fails the scan is never signed, so "signed" means
"scanned clean", not just "built".

### Verifying before the deploy — and what "verify" actually checks

Verification runs where the image is consumed, not where it is
built: the deploy job, or the cluster's admission policy. It
checks three things, and all three must pass:

```bash
cosign verify \
  --certificate-identity-regexp 'https://github.com/Allen5288/.*' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  ghcr.io/allen5288/medical-ai:${{ github.sha }}
```

- **The signature is valid** — the digest matches what was signed.
- **The signer is the workflow** — the certificate identity is the
  repo's Actions workflow, not any GitHub user with a cosign key.
  The regexp pins it to this repo; a signature from another repo
  fails the check.
- **The issuer is GitHub's OIDC** — the certificate came from the
  Actions identity provider, not a self-signed key somebody made
  up this morning.

If verification fails, the deploy stops. Not "warn and continue" —
a warning the deploy ignores is a control that does not exist.
The failure mode to design for is a deploy blocked by a good
signature check (the image was rebuilt, the workflow changed);
the fix is re-running the build, not skipping the check.

### The SBOM: a list of everything inside the image

An SBOM (Software Bill of Materials) is the ingredient list for
the image: every package, every version, every source. Generate
it with syft, from the same image the scan checked, and attach it
to the image with cosign so it travels with the digest it
describes:

```bash
# Generate from the built image — same digest the scan checked
syft packages ghcr.io/allen5288/medical-ai:${{ github.sha }} \
  -o spdx-json > sbom.spdx.json

# Attach it to the image, so it cannot be separated from the digest
cosign attach sbom --sbom sbom.spdx.json \
  ghcr.io/allen5288/medical-ai:${{ github.sha }}
```

Why the SBOM earns its place next to the signature:

- **The next CVE is a lookup, not an investigation.** When a CVE
  lands in `libzstd1` — the one Part 8's scan already found in
  the base image — the question "which of our images contain it?"
  is answered by searching the SBOMs, not by rebuilding and
  re-scanning every image.
- **The scan and the SBOM agree.** Trivy can consume the SBOM
  directly (`trivy sbom sbom.spdx.json`), so the scan result and
  the shipped list describe the same packages. Two different
  lists of "what is in this image" is how a vulnerable package
  hides.
- **The SBOM is signed too.** Attaching it with cosign means the
  SBOM is part of the signed artifact — a tampered SBOM fails the
  same verification as a tampered image.

### What signing does not do

- **It does not make a bad image good.** A signed image with a
  known HIGH vulnerability is still vulnerable — the signature
  says who built it, not that it is safe. The Trivy gate from
  Part 7 is still the check that decides whether the image is
  signed at all.
- **It does not prove the code is correct.** The signature chains
  back to a commit, and the commit is only as good as the review
  that approved it. Supply-chain security proves provenance, not
  quality.
- **It does not survive a sloppy workflow.** If the build job can
  be triggered by a pull request from a fork, the signer is still
  "the workflow" — and an attacker who can run the workflow can
  get a valid signature on a malicious image. The signing step
  belongs in the job that only runs on pushes to main, after
  review, never in a PR build.

### The pipeline, end to end, as it stands now

```text
push to main
  → build multi-stage image (Part 2, measured Part 8)
  → Trivy gate: HIGH/CRITICAL, --ignore-unfixed (Part 7)
  → sign the digest with cosign, keyless OIDC (this part)
  → generate the SBOM with syft, attach it to the image (this part)
  → deploy only after cosign verify passes (this part)
  → nightly Trivy scan of the deployed image (Part 7)
```

Each step's output is the next step's input, and the signature is
what ties them to one digest. Remove any one step and the chain
has a gap a substitution can fit through.

## Part 10 — Pinning digests and reproducible builds (2026-12-03)

Part 9 made the signature meaningful by tying it to a digest: the
deploy runs exactly the image CI scanned and signed. But look at
the Dockerfile Part 2 wrote — every stage starts with
`FROM python:3.12-slim`. That is a tag, and a tag is a pointer
that moves.
Rebuild next week and `python:3.12-slim` is a newer
Python patch release on a newer Debian snapshot, with different
system packages inside. The image still builds, the tests still
pass, and the thing running in production is not the thing that
was scanned last week — it is a different image that happens to
share a name. Pinning the digest closes that gap: the Dockerfile
names the exact image, byte for byte, and a rebuild of the same
commit produces the same image, or the difference is visible
instead of silent.

### Why tags move, and why that matters here

A tag is a label the publisher re-points on every release.
`python:3.12-slim` today is one digest; after the next security
update it is another, with a different `libzstd1` — the package
Part 8's scan already flagged — possibly fixed, possibly replaced
by a new one. Three consequences:

- **The scan result stops describing the image.** Part 7's Trivy
gate passed on Monday's digest. A rebuild on Friday pulls a
different base, and the gate's verdict from Monday says nothing
about it. The pipeline in Part 9 signs the new digest, but the
scan that justified the signature was for the old one — unless
the scan runs on every build, which it does in Part 5's
pipeline, and the point is that the rebuild should not be a
surprise at all.
- **"It worked on my machine" becomes "it worked last Tuesday."**
A bug that appears in production but not in dev may be a base
image difference, not an application difference — and it is the
hardest kind to debug, because nothing in the repo changed.
- **Rollbacks stop being rollbacks.** Rolling back to last week's
tag pulls this week's digest. The only rollback that means
anything is a rollback to a digest.

### Pinning: name the digest, not the tag

Get the digest of the base image first — never type one from
memory, and never copy one from a blog post:

```bash
docker buildx imagetools inspect python:3.12-slim
# or: docker pull python:3.12-slim   # the output prints the digest
```

Then pin it in the Dockerfile, in **both** stages. Pinning only
the runtime stage leaves the build environment drifting, and the
build environment is where the compiled dependencies come from:

```dockerfile
# ---- Stage 1: build ----
FROM python:3.12-slim@sha256:<digest from imagetools inspect> AS builder
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN pip install --no-cache-dir --target /app/deps -r requirements.txt

# ---- Stage 2: runtime ----
FROM python:3.12-slim@sha256:<digest from imagetools inspect>
WORKDIR /app
COPY --from=builder /app/deps /app/deps
COPY . .
```

Two details. First, the tag stays in the line before the `@` —
`python:3.12-slim@sha256:...` — so a human reading the file still
knows what the image is; the digest is what Docker actually
pulls. Second, the two stages can pin **different** digests if
the builder and the runtime need different bases, but for this
app they are the same image, so one digest serves both — and one
digest is one thing to update, not two.

### What pinning does not fix: the application dependencies

The digest pins the base image. It says nothing about what `pip
install` pulls inside it. A `requirements.txt` that says
`requests` with no version moves exactly the way the tag did —
next week's build gets a newer `requests`, and the image digest
changes for a reason no one recorded. The pin has to happen at
both layers:

- **Base image:** the digest, in the Dockerfile (this part).
- **Application dependencies:** a lockfile — `uv.lock` for this
app, or a `requirements.txt` with every package pinned to an
exact version. Part 2's Dockerfile already copies `uv.lock`;
the point is that the lockfile must be committed and the build
must use it (`uv sync --frozen`), or the lockfile is decoration.

Pin one layer and not the other, and the build still drifts — it
just drifts from a place nobody is looking.

### Reproducible builds: the same commit, the same digest

A pinned base and a lockfile make the *inputs* identical. A
reproducible build makes the *output* identical too: build the
same commit twice, and the image digest is the same both times.
The things that break that are almost always timestamps:

- **Image metadata.** Docker stamps the image with a build time.
Set `SOURCE_DATE_EPOCH` from the commit time, so two builds of
the same commit stamp the same time:
  ```bash
  export SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
  docker buildx build --build-arg SOURCE_DATE_EPOCH=$SOURCE_DATE_EPOCH .
  ```
  BuildKit honours `SOURCE_DATE_EPOCH` for the image's created
  timestamp. The commit time is the right value — it is the one
  timestamp that is the same for everyone building this commit.
- **Files created during the build.** Anything that embeds the
wall-clock time — a generated version file, a log line baked
into the image — breaks reproducibility. The fix is the same
one: derive the time from the commit, never from `date`.
- **Downloads that move.** A `curl` of an unpinned binary in the
Dockerfile is a tag by another name. If the Dockerfile must
download something, pin the version in the URL and verify the
checksum, or the digest check below will catch it — that is
what the check is for.

### The determinism check: build twice, compare digests

Reproducibility is a claim; the check is two builds:

```bash
docker buildx build --no-cache --iidfile /tmp/build-a.iid -t medical-ai:check .
docker buildx build --no-cache --iidfile /tmp/build-b.iid -t medical-ai:check .
diff /tmp/build-a.iid /tmp/build-b.iid && echo "reproducible"
# or compare what the registry sees:
docker images --digests medical-ai
```

`--no-cache` matters: a cached layer is not a rebuild, and the
check would pass for the wrong reason. If the digests differ, do
not shrug and ship the second one — the difference is a real
input that moved (a timestamp, an unpinned download, a lockfile
that was not actually frozen), and finding it is the point of the
check. Run this in CI on every push to main: a build that is not
reproducible is a build whose provenance cannot be verified, and
Part 9's signature is only as good as the provenance behind it.

### Keeping pinned digests fresh: Renovate / Dependabot

A pinned digest goes stale — that is the point. The update must
be an explicit, reviewed change, not a silent drift. Both tools
handle it:

- **Dependabot**, `docker` ecosystem, watches the Dockerfile and
opens a PR when the pinned image has a new digest. The PR
re-runs the pipeline — Trivy gate (Part 7), signing (Part 9) —
so a base-image update is a scanned, signed change.
- **Renovate**, dockerfile manager, does the same and also covers
digests pinned in other places (GitHub Actions versions, for
example). Either tool is fine; pick one and let it own the
updates. What must not happen is a human editing a digest by
hand every month — that is how a digest gets copied wrong, and
a wrong digest fails loudly at build time, which is at least
honest.

### The pipeline, end to end, as it stands now

```text
push to main
  → build multi-stage image from pinned digests + lockfile (Parts 2, 10)
  → determinism check: build twice, digests must match (this part)
  → Trivy gate: HIGH/CRITICAL, --ignore-unfixed (Part 7)
  → sign the digest with cosign, keyless OIDC (Part 9)
  → generate the SBOM with syft, attach it to the image (Part 9)
  → deploy only after cosign verify passes (Part 9)
  → nightly Trivy scan of the deployed image (Part 7)
  → Renovate / Dependabot opens a PR when a pinned digest has an update (this part)
```

The signature from Part 9 now means something stronger than
"this digest was built by this workflow": with the digest pinned
in the repo and the build reproducible, the digest in the deploy
is the digest in the commit, and anyone can rebuild that commit
and check. A rebuild is a proof instead of a hope.



## Part 11 — Multi-arch images: one tag, two architectures (2026-12-04)

Part 10 made one digest mean one build. This part is about the
fact that "one build" was only ever one architecture: everything
so far was built and measured on amd64. The developers on Apple
Silicon Macs run arm64, the CI runners run amd64, and the Azure
Container Apps in Part 4 run amd64. One tag has to serve both,
or someone pulls an image their machine cannot run.

### The symptom: `exec format error`

Pull an amd64-only image on an arm64 host and try to run it:

```text
exec /usr/local/bin/python: exec format error
```

The container starts, the kernel looks at the binary, and the
binary is for the wrong CPU. Nothing in the Dockerfile is wrong
and nothing in the app is wrong — the tag simply holds one
architecture, and this host is the other one. The confusing
version is the silent one: Docker Desktop can run the wrong
arch under emulation, so the image appears to work on a dev
machine and only fails when it deploys somewhere without the
emulator. An error you can see is better than a slowness you
cannot explain, and both are the same root cause: the tag did
not say which architectures it covers, because it only covered
one.

### The manifest: one tag, one image per architecture

A multi-arch tag is not one image. It is a manifest list: the
tag points at a list, and the list points at one image digest
per architecture. The registry serves the entry that matches
the machine asking:

```bash
docker buildx imagetools inspect python:3.12-slim
# Digest: sha256:<the manifest-list digest>
# Manifests:
#   Name:      python:3.12-slim@sha256:<digest>
#   MediaType: application/vnd.oci.image.index.v1+json
#   Platform:  linux/amd64
#   Name:      python:3.12-slim@sha256:<digest>
#   MediaType: application/vnd.oci.image.index.v1+json
#   Platform:  linux/arm64
```

Two things follow from that shape. First, a node pulls only its
own architecture's image — the arm64 host downloads the arm64
entry, never the amd64 one, so deploy bandwidth does not double
when the tag gains a second architecture. Second, the digest in
`FROM python:3.12-slim@sha256:...` (Part 10) has to be the
manifest-list digest, the one at the top of that output — not
one of the per-architecture digests underneath it. A
per-architecture digest is one arch only: pin that, and the
other arch's build resolves to the wrong image or fails. Pin
the list, and BuildKit picks the right entry per platform.

### Building for two architectures: buildx and builders

The default `docker` driver builds for the host architecture
only. Multi-arch needs BuildKit's `buildx` with a builder that
knows about more than one platform:

```bash
docker buildx create --name multi --use
docker buildx inspect --bootstrap
docker buildx build --platform linux/amd64,linux/arm64 \
  -t medical-ai:multi --push .
```

Three details. First, `--push` is not optional here: a
multi-arch build cannot be loaded into the local daemon
(`--load` holds one image, and a manifest list is not one
image), so the output has to go to a registry. Second, the
builder has to exist before the build — `create --use` makes
it, `inspect --bootstrap` starts it. Third, the platforms are
named, not discovered: `--platform linux/amd64,linux/arm64`
is the whole list, and forgetting one is how a tag quietly
loses an architecture.

### Emulation vs native builders: the real trade-off

A builder builds each architecture somehow, and there are two
ways: emulate the other arch on one machine, or build each arch
on a machine of that arch.

- **Emulation (QEMU).** The builder runs the other
  architecture's binaries through QEMU, so one amd64 runner
  can build the arm64 image. In GitHub Actions that is one
  step, `docker/setup-qemu-action`, before the buildx step
  Part 5 already has. It works, and for a pure-Python app like
  this one it usually works fine — but the whole build runs
  through an emulator, so it is noticeably slower than a
  native build, and some things fail under emulation that pass
  natively: a compiled dependency that assumes the host arch, a
  test that reads CPU details, a build step that downloads a
  binary for the wrong arch. An emulated build that passes is
  still a real build; an emulated test that fails may be
  telling you about the emulator, not the code.
- **Native builders.** Each architecture builds on its own
  machine: a matrix job (one runner per arch, each pushing its
  arch's image), joined into one tag with
  `docker buildx imagetools create -t medical-ai:multi
  medical-ai:multi-amd64 medical-ai:multi-arm64` — or a cloud
  builder that provisions both. Slower to set up, faster to
  run, and the failure modes are the app's own, not the
  emulator's.

The rule: build native where you can, emulate only as a
fallback. For this app the pragmatic split is the one Part 5's
pipeline already implies — tests run on the runner's own arch
(see below), and the multi-arch build is for the tag that
deploys, not for every pull request.

### Platform-specific base images: the Dockerfile usually needs no change

`python:3.12-slim` already ships both architectures — the
`imagetools inspect` output above lists amd64 and arm64. The
Dockerfile from Part 2 needs no platform line at all, and adding
one would be a bug: `FROM --platform=linux/amd64 python:3.12-slim`
pins the whole build to amd64, and the arm64 entry silently
becomes an amd64 image. The risk is not the base image, it is
what the Dockerfile installs into it:

- **An arch-specific download.** A `curl` of a binary with
  `x86_64` in the URL fetches the amd64 binary on both builds,
  and the arm64 image then carries a binary it cannot run.
  The fix is a per-arch URL (BuildKit's `TARGETARCH` build
  arg: `ARG TARGETARCH` then pick the download by its value),
  or a package the package manager resolves per arch.
- **A wheel with no arm64 build.** `pip install` resolves
  wheels per architecture. A package that only publishes amd64
  wheels falls back to building from source on arm64 — which
  needs a compiler in the builder stage, or the build fails.
  The failure is loud, which is honest: it says the dependency
  does not support the second architecture, and the answer is a
  different version or a different package, not a flag.
- **A test that assumes the arch.** Anything that reads
  `platform.machine()` or `/proc/cpuinfo` and asserts on it
  will pass on one arch and fail on the other. The Part 5 test
  job runs `pytest` inside the image on the runner's arch, so
  it only ever tests one — which is the next section's point.

### The pipeline change: test one arch, push both

Part 5's workflow already sets up Buildx in both jobs. The
change for multi-arch is small, and the constraint is the test
job: `docker run ... pytest` runs the image, and a multi-arch
image cannot be loaded into the runner's daemon, so the test
job keeps building single-arch for the runner (`load: true`,
unchanged), and only the push job builds both:

```yaml
      # build-test-scan job: unchanged, except the QEMU step is
      # not needed here — it tests the runner's own arch.
      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3
      - name: Build image
        uses: docker/build-push-action@v6
        with:
          context: .
          file: ./Dockerfile
          push: false
          load: true
          tags: ${{ env.IMAGE_NAME }}:${{ github.sha }}
          cache-from: type=gha
          cache-to: type=gha,mode=max

      # push-and-deploy job: add QEMU, add platforms.
      - name: Set up QEMU
        uses: docker/setup-qemu-action@v3
      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3
      - name: Build and push (SHA + latest, both architectures)
        uses: docker/build-push-action@v6
        with:
          context: .
          file: ./Dockerfile
          push: true
          platforms: linux/amd64,linux/arm64
          tags: |
            ${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}:${{ github.sha }}
            ${{ env.REGISTRY }}/${{ env.IMAGE_NAME }}:latest
          cache-from: type=gha
          cache-to: type=gha,mode=max
```

The honest gap in that shape: the arm64 image is built but
never test-run in CI — the tests ran on the amd64 image. The
Dockerfile is the same, and the pure-Python app has no
arch-specific code, so the risk is small, but it is not zero:
the arm64 entry is the one artefact in the pipeline that ships
untested. The fix, when it matters, is a second test job on an
arm64 runner (GitHub now offers them), running the same
`docker run ... pytest` against the arm64 build. Until then,
the first arm64 run after deploy is the test — say so in the
deploy notes, don't pretend CI covered it.

### Size and cost: what doubles, and what does not

Part 8 measured the amd64 multi-stage image for real:
130,291,716 bytes on disk (~130 MB), against a 119,430,474-byte
(~119 MB) base image floor. The arm64 build of the same
Dockerfile was **not measured here** — there is no Docker
daemon in this environment, containers cannot start here, and
a multi-arch build cannot be faked by hand. The number to fill
in, where Docker lives:

```bash
docker buildx imagetools inspect medical-ai:multi
# lists each architecture's image with its size — compare the
# arm64 entry with the amd64 one above.
docker manifest inspect -v medical-ai:multi
# the same list, with the per-arch digests.
```

What can be said without the measurement: registry storage
roughly doubles (two images under one tag, each near the same
size — the layers differ only where the architecture does), a
node pulls only its own entry so deploy bandwidth does not
double, and the real cost is build minutes. An emulated
arm64 build takes significantly longer than the native amd64
one; native builders keep it near single-arch time. At the
volumes in this file that is CI minutes, not a new bill — the
Consumption-plan deploy in Part 4 does not care how many
architectures the tag holds.

### Signing and the SBOM, per arch (Part 9, extended)

Part 9 signs a digest and attaches an SBOM. With two
architectures there are three digests, not one: the manifest
digest and one image digest per arch. Sign the manifest, not
one arch:

```bash
cosign sign --yes medical-ai:multi@sha256:<manifest digest>
cosign verify medical-ai:multi@sha256:<manifest digest>
# verifying the tag checks the manifest, which covers both entries.
syft medical-ai:multi --platform linux/amd64 -o spdx-json > sbom-amd64.json
syft medical-ai:multi --platform linux/arm64 -o spdx-json > sbom-arm64.json
```

A signature on the amd64 digest alone says nothing about the
arm64 image — and the arm64 image is the one CI never
test-ran. The SBOM is per arch for the same reason: the two
images share the Python dependencies, but a compiled package
can differ between them, and the SBOM is supposed to describe
what is actually inside each image.

### The determinism check, per arch (Part 10, extended)

Part 10's check — build twice, digests must match — now runs
once per architecture: the amd64 build twice, the arm64 build
twice, and the manifest digest compared too. A pinned digest
that drifted on one arch only is the same failure as a drift
anywhere else: a real input moved, and finding it is the point
of the check. The pin itself is the manifest-list digest (see
above) — one digest in the Dockerfile, two images behind it.

### The pipeline, end to end, as it stands now

```text
push to main
  → build multi-stage image from pinned digests + lockfile (Parts 2, 10)
  → determinism check: build twice per arch, digests must match (Parts 10, 11)
  → Trivy gate: HIGH/CRITICAL, --ignore-unfixed (Part 7)
  → sign the manifest digest with cosign, keyless OIDC (Parts 9, 11)
  → generate one SBOM per arch with syft, attach it to the image (Parts 9, 11)
  → push both architectures under one tag (this part)
  → deploy only after cosign verify passes (Part 9)
  → nightly Trivy scan of the deployed image (Part 7)
  → Renovate / Dependabot opens a PR when a pinned digest has an update (Part 10)
```

## Part 12 — Registry cache for multi-arch builds (2026-12-05)

Part 11 made one tag cover two architectures, and Part 5's cache
made a single-arch rebuild fast. Put the two together and the
cache stops working the way Part 5 promised — not because the
cache is broken, but because the cache Part 5 built was never
shared across architectures in the first place.

### Why the Part 5 cache is per runner and per arch

The `type=gha` cache from Part 5 stores build layers in the
GitHub Actions cache, which is scoped to the repository and the
runner that wrote it. Two facts follow, and both hurt a
multi-arch build:

- **Per runner.** A cache written by one runner is not
  guaranteed to be visible to another. A workflow that builds
  amd64 on one runner and arm64 on another — or the same runner
  on a different day, after the cache was evicted — starts cold.
- **Per arch.** Buildx builds each architecture as a separate
  build, and each build writes its own cache entries. The amd64
  build caches the layers it produced; the arm64 build cannot
  reuse them, because a compiled layer for one CPU is not the
  same bytes as the same layer for another. The two builds redo
  the work the other already did — same Dockerfile, same
  dependencies, same steps, twice — and the arm64 half runs
  under QEMU emulation, which is where the time goes.

The result is the failure Part 11 named but did not fix: the
emulated arm64 build dominates CI time. Part 5's cache made the
amd64 rebuild fast; it never made the arm64 rebuild fast, because
the arm64 build never had a cache to read.

### The registry cache: one cache, shared across builders

A registry cache stores the build layers as an image in a
container registry, and every builder — any runner, any
architecture — reads from the same place:

```yaml
# .github/workflows/build.yml — the cache lines change, nothing else
- name: Build and push
  uses: docker/build-push-action@v6
  with:
    context: .
    platforms: linux/amd64,linux/arm64
    push: true
    tags: ghcr.io/allen5288/medical-ai:latest
    cache-from: type=registry,ref=ghcr.io/allen5288/medical-ai:buildcache
    cache-to: type=registry,ref=ghcr.io/allen5288/medical-ai:buildcache,mode=max
```

Two lines change from the Part 5 workflow: `cache-from` and
`cache-to` point at a registry image instead of `type=gha`. The
`ref` is the cache image — a separate tag, `buildcache`, that
holds layers and nothing else. It is not deployed, not scanned
by the Part 7 nightly job, and not signed by the Part 9 cosign
step; it is scaffolding, and it is named like scaffolding so
nobody mistakes it for a release. The `mode=max` is the part
that matters, and it is the part most people get wrong.

### `mode=max` vs `mode=min`, and the storage it costs

| Mode | What is cached | When it wins | What it costs |
|---|---|---|---|
| `mode=min` (the default) | Only the layers in the final image | The final image rarely changes shape | Small cache, but intermediate layers are rebuilt every time |
| `mode=max` | Every layer, including intermediate build stages | A dependency install or compile step changes rarely but is slow | A larger cache image — every intermediate layer is stored |

`mode=min` caches the layers that end up in the image and drops
the rest. For a multi-stage build like Part 2's, that means the
builder stage — the `pip install`, the compile, the slow part —
is not cached, because it is not in the final image. The rebuild
re-runs exactly the step the cache was supposed to save.
`mode=max` caches everything, including the builder stage, so a
rebuild that changes only the last `COPY` reuses the whole
dependency install. That is the saving that matters here: the
emulated arm64 compile is the slow step, and `mode=max` is what
keeps it from running again.

The price is storage. A `mode=max` cache image is roughly the
size of the full build context plus every intermediate layer —
larger than the image itself, and it grows with every build that
adds a layer. A registry charges for that storage, and a cache
that is never pruned grows until someone notices the bill. The
honest trade-off: `mode=max` buys CI minutes with registry
storage, and whether that is a good trade depends on which one
costs more in your account.

### Cache key discipline: one cache per branch, or one shared main cache

A cache is only as good as its key, and the registry cache's key
is the `ref` — the tag. Two disciplines, and the choice is the
same one as the Part 5 branch cache:

- **One cache image per branch.** `buildcache-<branch>` keeps
  each branch's cache separate, so a feature branch that changes
  a dependency does not poison `main`'s cache with layers `main`
  will never use. The cost is a cache per branch, and a cold
  cache the first time a branch builds.
- **One shared `main` cache.** Every branch reads the `main`
  cache and writes its own layers back only if the workflow is
  told to. A feature branch gets a warm cache on its first build
  — the common layers are already there — and `main` stays the
  source of truth. The risk is a branch writing a bad layer into
  the shared cache, so the write is usually restricted to `main`
  and the branches read only.

The practical shape, and the one this workflow uses: branches
read the `main` cache, only `main` writes it. A feature branch
builds fast on the first try, and a bad layer from a branch can
never land in the cache `main` depends on. Buildx stores the
per-arch layers under the same `ref`, so one cache tag covers
both architectures — the same shape as Part 11's manifest.

### The emulated arm64 build, and what the cache actually saves

The arm64 build is slow for one reason: it runs under QEMU
emulation on an amd64 runner, and emulation makes a compile
step several times slower than the same step natively. The
registry cache does not make emulation faster. It makes the
emulated step unnecessary on most builds — the compiled layer is
already in the cache, so the build skips it and only runs the
steps whose inputs changed. The saving is proportional to how
little changed: a rebuild that touches only the application code
reuses the dependency install and the compile, and the emulated
part shrinks to the final copy and packaging.

What the cache does not do: it does not help the first build of a
new architecture, it does not help a build where the base image
digest changed (Part 10's pin moved, so every layer below it is
invalid), and it does not make the cache itself free — pulling
the cached layers over the network still takes time, and on a
fast runner with a slow registry the pull can cost more than the
rebuild it saves. The cache is a trade, not a cure.

### What to measure — and the honest note on timings

No timings were measured for this part in this environment — the
builds here run where Docker lives, not where this note is
written, and inventing a "before and after" number would be
worse than giving none. The measurement is simple, and it is
worth doing on the first build after the cache lands:

```bash
# Build minutes before and after, from the workflow run history:
# the Actions tab shows the duration of each run — compare the
# last five runs on main before the cache with the first five
# after it, per architecture if the workflow splits them.

# Time a rebuild that changes only the application code:
time docker buildx build --platform linux/amd64,linux/arm64 \
  --cache-from type=registry,ref=ghcr.io/allen5288/medical-ai:buildcache \
  --cache-to type=registry,ref=ghcr.io/allen5288/medical-ai:buildcache,mode=max \
  --push -t ghcr.io/allen5288/medical-ai:latest .

# What the cache is costing in storage:
docker buildx imagetools inspect ghcr.io/allen5288/medical-ai:buildcache
# and the registry's usage page for the repository, month on month.
```

Three numbers, and only three: build minutes per run before and
after, the wall-clock time of a code-only rebuild, and the size
of the `buildcache` image over a month. If build minutes do not
fall, the cache is not being read — check that the `ref` matches
between `cache-from` and `cache-to`, and that the branch writing
the cache is the branch you think it is.

### The pipeline, end to end, as it stands now

```text
push to main
  → build multi-stage image from pinned digests + lockfile (Parts 2, 10)
  → determinism check: build twice per arch, digests must match (Parts 10, 11)
  → Trivy gate: HIGH/CRITICAL, --ignore-unfixed (Part 7)
  → sign the manifest digest with cosign, keyless OIDC (Parts 9, 11)
  → generate one SBOM per arch with syft, attach it to the image (Parts 9, 11)
  → push both architectures under one tag (Part 11)
  → registry cache: read + write buildcache, mode=max, main writes only (this part)
  → deploy only after cosign verify passes (Part 9)
  → nightly Trivy scan of the deployed image (Part 7)
  → Renovate / Dependabot opens a PR when a pinned digest has an update (Part 10)
```

## Part 13 — Pruning the registry cache (2026-12-06)

Part 12 wired the registry cache in: every build reads and writes
the `buildcache` image, `mode=max`, main writes only. It works —
build minutes fell, code-only rebuilds are fast. But a cache that
is only ever written to is a cache that grows without bound, and
this part is the other half of the deal: what the cache costs
month on month, and the retention rule that keeps it from growing
forever.

### What the cache costs, and why it grows

Registry storage is billed per GiB-month, and a `mode=max` cache
is the fastest-growing object in the registry. Every layer of
every stage is cached, and every push that changes a layer adds a
new cache entry — the old entry is not replaced, it is kept,
because a build on another branch might still need it. A month of
daily builds on two architectures is a month of layer history,
and the `buildcache` image quietly becomes one of the largest
things you pay for. It does not show up as a line item you
recognise — it shows up as storage that grows a little every week
and never comes back down.

The first step is to measure it, not to guess. The size is
readable from the registry, the same way Part 6 read the size of a
base image from the Docker Hub API:

```bash
# How big is the cache right now, and how fast is it growing?
# Run where Docker lives; the registry bills what this reports.
docker buildx imagetools inspect <registry>/<image>:buildcache \
  --format '{{ json .Manifest }}' | python3 -c \
  "import json, sys; print(sum(l['size'] for l in json.load(sys.stdin)['layers']))"
```

That number, once a week, is the whole measurement: the size this
week, the size last week, and the difference. If the difference is
roughly the size of one build's changed layers, the cache is doing
what it should. If it grows by a full image a week, something is
defeating the cache — usually a layer that changes on every build
(a timestamp, a build date baked into a file) and invalidates
everything above it. Fix that layer before pruning anything; a
cache that grows because it never hits is not a retention problem,
it is a build problem, and Part 2's layer-ordering rules are where
it gets fixed.

### The retention rule

Buildx has no prune command for a registry cache, so the rule has
to be enforced by something else. The rule itself is two numbers,
and both come from the bill, not from a blog post:

- **A time rule:** cache entries older than 30 days go. Thirty
  days covers a monthly release cycle and a holiday — a branch
  that has not built in a month is not going to benefit from a
  warm cache, and its layers are the ones that cost the most to
  keep for the least return.
- **A size rule:** the cache is capped at a size you choose from
  the storage line on the bill. Pick the number by working
  backwards: how many GiB-months is a faster build worth? If the
  cache saves ten build-minutes a run and a run happens twenty
  times a month, the cache is worth the minutes it saves, and
  nothing more. A cache bigger than that is storage you are
  paying for twice — once to store it, once in the pull time to
  read it.

Which branches keep a cache is the third part of the rule, and it
follows from Part 12: main writes the cache, and main is the
branch that benefits from it. A feature branch that lives for two
days does not need its own cache history — it reads main's cache
and writes nothing. The retention rule is therefore per-branch:
main's cache is kept to the time and size rules, and a feature
branch's cache, if one exists at all, is deleted when the branch
is deleted. A CI job on branch deletion that deletes the branch's
cache tag is a dozen lines and removes the largest source of
stale entries — dead branches — at the moment they die.

### How to actually prune it

There are three ways, in order of preference:

1. **Rebuild the cache from scratch, on a schedule.** A weekly
   build with `cache-to: type=registry,ref=...:buildcache,mode=max`
   and no `cache-from` writes a fresh cache containing only the
   layers the current build needs. The old entries are orphaned
   — the registry still stores them until they are deleted, but
   no build reads them, and the next step removes them. This is
   the simplest option because it uses the same build the team
   already runs; the cost is one cold-cache build a week, which
   is the price of a bounded cache.
2. **Delete the cache image by tag, via the registry API.** Most
   registries expose a delete endpoint (or a tool like `crane`
   that wraps it). Delete the `buildcache` tag, then rebuild it
   with the next main build. Note the precondition: the registry
   must have deletion enabled — some registries disable it by
   default, and the delete call will fail silently or be refused.
   Check that before relying on it, and do not discover it during
   a release.
3. **Tag the cache per branch and delete stale tags.** The
   `cache-to` ref takes a tag, so a branch's cache can live at
   `<image>:buildcache-<branch>`. A scheduled job lists the tags,
   compares them against live branches, and deletes the ones
   whose branch is gone. This is the most precise option and the
   most machinery — worth it when the repo has many short-lived
   branches, overkill for a repo with one long-lived branch.

Whichever way is chosen, two safety rules apply. Never prune the
cache a release build needs in the middle of a release — prune on
a schedule (weekly, off-peak), not on every push, and never as a
step in the release pipeline. And keep the last-known-good cache
tag as a fallback: before a prune, the current `buildcache` tag is
copied to `buildcache-backup`, so a bad prune is a re-tag away
from recovery instead of a cold rebuild during an incident.

### The trade-off, measured

Pruning too aggressively costs build minutes: a cold cache means
every layer rebuilds, and the next main build after a prune is the
slowest build of the week. Pruning too little costs storage. The
number that decides between them is Part 12's three numbers —
build minutes per run before and after, the wall-clock time of a
code-only rebuild, and the size of the `buildcache` image over a
month. After a prune, watch the first two: if build minutes double
and stay doubled, the retention window is too short, and the
prune threw away layers the next build needed. If they barely
move, the prune was free, and the window can be shorter. The
storage number is the one that justifies the prune in the first
place — if it does not fall, the prune did not work, and the cause
is usually that the registry keeps deleted layers until a garbage
collection runs. Some registries garbage-collect on a schedule of
their own; the delete is not the reclaim, and the bill is the
proof, not the API response.

### The pipeline, end to end, as it stands now

```text
push to main
  → build multi-stage image from pinned digests + lockfile (Parts 2, 10)
  → determinism check: build twice per arch, digests must match (Parts 10, 11)
  → Trivy gate: HIGH/CRITICAL, --ignore-unfixed (Part 7)
  → sign the manifest digest with cosign, keyless OIDC (Parts 9, 11)
  → generate one SBOM per arch with syft, attach it to the image (Parts 9, 11)
  → push both architectures under one tag (Part 11)
  → registry cache: read + write buildcache, mode=max, main writes only (Part 12)
  → weekly cache prune: rebuild the cache from scratch, delete stale branch tags (this part)
  → deploy only after cosign verify passes (Part 9)
  → nightly Trivy scan of the deployed image (Part 7)
  → Renovate / Dependabot opens a PR when a pinned digest has an update (Part 10)
```

### The test for this part

Three numbers, and only three: the `buildcache` size before and
after the first prune, the build minutes on the next main build
after the prune, and the storage line on the next registry bill.
If the size does not fall, the delete did not reclaim anything —
check the registry's garbage collection. If build minutes stay
high after the prune, the retention window is too short. If the
bill does not move, the cache was never the expensive part, and
the retention rule can relax.

## Part 14 — Cache invalidation: when a cached layer goes stale, and how to bust it deliberately (2026-12-07)

Parts 12 and 13 built a registry cache and then pruned it.
Neither part answered the question that actually bites in
practice: the cache says the layer is unchanged, and the layer
is lying. A cached layer is a bet that the inputs that produced
it have not changed, and the bet is only as good as the key
that records those inputs. When the key is wrong, the build is
fast, green, and wrong — the worst combination, because nothing
in the pipeline complains.

### The key is the contract

BuildKit computes a cache key from the inputs to a step: the
command text, the files copied in, the base image digest. If
any of those changes, the key changes and the layer rebuilds.
The failures all come from inputs the key does not see. A
`RUN` step that downloads a file from the internet has a
command that never changes and a result that changes every
day — the cache key is stable while the world moved on. A step
that reads the time, or a version that comes from an API, or a
package index that updates under a floating tag, all produce
the same key for a different result. The fix is to make the
invisible input visible: pin the version in the command, copy
a lockfile in before the install, or add a cache-busting
argument — `ARG CACHE_BUST=2026-12-07` — that changes when
you want the step to rebuild. The argument is a deliberate
lie detector: it forces a new key, and the rebuild proves
whether the old layer was still true.

The same rule applies to the base image. Part 10 pinned the
digest, which is why the cache key for the first stage is
trustworthy; a floating tag like `node:22-alpine` is a key
that can change meaning without changing text, because the
registry can move the tag to a new image. A cache that trusts
a floating tag will serve a layer built from yesterday's
`node:22-alpine` against today's, and the build will pass
while the runtime quietly differs. Pinned digests are not
just a supply-chain decision — they are what makes the cache
key honest.

### The layer that lies about being unchanged

The subtlest stale layer is the one whose inputs genuinely did
not change, but whose meaning did. The lockfile is the classic
case: `npm ci` with an unchanged lockfile produces the same
layer, and that is correct — until the lockfile itself is the
thing that is wrong, pointing at a tarball that the registry
has since replaced or a version with a known vulnerability
that the audit now flags. The cache cannot know the lockfile
is wrong; it only knows it is unchanged. This is where the
`--no-cache` decision lives, and it is a decision, not a
habit: rebuilding everything on every push is the most
expensive way to be safe, and caching everything is the
cheapest way to be wrong. The middle is targeted busting —
rebuild from the step that owns the suspect input, and let
the steps before it stay cached, with
`docker build --no-cache-filter <stage>`.

There is also the layer that is stale because the cache
itself was poisoned: a build on a branch wrote a layer under
a key that main later reuses, and the branch's layer carries a
branch-only change — a debug flag, a test credential, a
different config. Part 12's rule that only main writes the
cache exists for exactly this reason, and it is a cache
correctness rule before it is a hygiene rule. A branch cache
is a private scratchpad; a shared cache is a promise that
every layer under a key means the same thing, whoever built
it.

### How to bust it deliberately

When a build is suspected stale, the diagnosis comes before
the rebuild. `docker build --progress=plain` shows which
steps were `CACHED` and which ran; a step that should have
rebuilt but shows `CACHED` names the lying key. Compare the
digest of the image built with the cache against one built
with `--no-cache`: if the digests differ, the cache was stale,
and the differing layer is the one to investigate. If they
match, the cache was honest and the problem is elsewhere —
the most common outcome, and the reason the diagnosis comes
first. Rebuilding everything because something feels stale
is how a team learns to distrust the cache and then stops
using it, which is the expensive lesson in the other
direction.

For the registry cache, the same check applies one level up:
`docker buildx build --cache-from` with a stale
`buildcache` image will serve the same stale layers, and the
bust is a fresh cache — rebuild once with `--no-cache` and
push the result as the new `buildcache`, which is the weekly
prune from Part 13 doing double duty as a cache reset. The
prune is not just storage hygiene; it is a scheduled moment
when every layer is proven fresh, and the build minutes on
the next main build are the receipt.

### The test for this part

Take the multi-stage image and deliberately poison one
layer: change a downloaded file's contents without changing
the `RUN` command, rebuild with the cache, and confirm the
image still contains the old file — the stale layer, proven.
Then add a cache-busting argument, rebuild, and confirm the
new file appears. Then rebuild with `--no-cache` and compare
digests against the busted build: they must match, which
proves the bust rebuilt exactly what the clean build would
have. Record the three digests — cached, busted, clean — in
the build log, because the next time a build is suspected
stale, those three numbers are the test, not a feeling.
## Part 15 — The build, measured honestly: build minutes, image size, and scan findings (2026-12-08)

### Three numbers decide whether a Dockerfile change is an improvement

Fourteen parts of technique — multi-stage builds, caching, pinning, signing, pruning — and none of them answers the only question that matters about a change: did it make things better? A Dockerfile change is an improvement only if it is measured, and the measurement is three numbers, taken the same way every time: build minutes, image size, and scan findings. Build minutes is what the change costs the team on every push. Image size is what it costs every deploy and every pull. Scan findings is what it costs in risk. A change that cuts the image by 40 MB and doubles the build time is not obviously good; a change that cuts the build time and adds a CRITICAL finding is not good at all. The three numbers together are the verdict, and any one of them alone is a sales pitch.

The numbers must be taken the same way every time, or they are not comparable. Build minutes means the clean-build time from the CI runner — same runner size, same cache state, measured from `docker buildx build` start to push finish — not the time on a developer's laptop, where the cache is warm and the network is fast. Image size means the compressed size of the pushed image, the number the registry reports, not the uncompressed size on disk; the compressed size is what travels over the network, and it is the number that decides how long a pull takes on a cold node. The one real number this file already has is of this kind: `python:3.12-slim` for amd64, 43,254,974 bytes compressed, about 41 MiB, taken from the Docker Hub API in Part 6 — a registry number, not a laptop number. Scan findings means the Trivy count by severity from the same scan gate as Part 5, run against the pushed image, with the same scanner version; a finding count that drops because the scanner was upgraded is not an improvement, it is a different ruler.

### The baseline is the build, not the aspiration

Every measurement needs a baseline, and the baseline is the last build on main, not the number in the documentation. The build log for a change therefore records six numbers: the three numbers before, and the three after, each with the commit they belong to. A pull request that changes the Dockerfile carries those six numbers in its description, and the reviewer reads them before reading the diff. A Dockerfile change with no numbers is a change whose effect is unknown, and the review should say so. The numbers also need the conditions attached: cache hit or cold, runner size, base image digest. A build that was fast because the cache was warm is not a fast build; a build that was slow because the registry was having a bad day is not a slow Dockerfile. The conditions are part of the measurement, and a number without its conditions is a rumour.

This is also where Part 14's discipline pays off. A stale cache layer makes the build fast and the image wrong; a cache that is pruned weekly makes the build honest. The measurement run should therefore be a cold-cache build at least once per change — `--no-cache`, or a fresh cache — because the warm-cache number measures the cache, and the cold-cache number measures the Dockerfile. The cold build is slower and more expensive, which is why it is run once per change and not on every push; the warm build is the everyday number, and the cold build is the audit. A team that only ever measures warm builds will believe its Dockerfile is faster than it is, right up until the cache is pruned and the build takes twice as long.

### The dashboard that keeps the numbers visible

Three numbers per build, recorded once, are a log. Three numbers per build, plotted over time, are a dashboard — and the dashboard is what stops the numbers from rotting. The dashboard is a page in CI, or a step in the pipeline that appends a row to a table: commit, branch, build minutes, compressed image size, scan findings by severity. The table is the history of every Dockerfile decision, and it answers the questions that memory cannot: when did the image get 30 MB bigger, and which change did it? When did the build time creep from four minutes to nine? Which change added the HIGH finding that the nightly scan from Part 7 keeps reporting?

The dashboard needs two features to be useful, and both are cheap. First, thresholds with a visible line: build minutes above ten, image size above the last release by more than ten percent, any CRITICAL finding — each of these marks the row, and a marked row blocks the merge until someone writes down why. The gate is the same idea as Part 5's Trivy gate, applied to all three numbers instead of one. Second, a trend, not just the latest value: a build time that rises by thirty seconds on five consecutive changes is a trend, and the fifth change is not the problem — the direction is. The dashboard's job is to make the direction visible before it becomes a problem, which is the same job as the uptime checks on the Health dashboard: a number that is watched is a number that gets fixed.

The dashboard itself must cost nothing, or it will not survive. A CI step that writes one row per build to a file in the repository, or to the pipeline's own artifacts, is enough; a separate monitoring service is not. The table can be a Markdown file in the repo, updated by the pipeline, with one row per main build — the same pattern as the build log this file has been keeping since Part 6. The point is not the tooling. The point is that the numbers are written down where the next person to change the Dockerfile will see them, instead of living in a CI log that expires in thirty days.

### What "improvement" means, written down

With the three numbers and the dashboard, the definition of an improvement can be written down, and it should be, in the repository, next to the Dockerfile: a change is an improvement if it improves at least one number without worsening any of the other two, measured cold-cache against the last main build. A change that cuts the image by 20 MB and adds a minute to the build is not an improvement under this rule — it is a trade-off, and a trade-off is discussed and decided, not merged silently. A change that cuts build time by removing a scan step is not an improvement either, because the scan findings number is no longer measured, and an unmeasured number is not zero. The rule is strict on purpose: a strict rule makes trade-offs explicit, and explicit trade-offs are the ones that get revisited when the conditions change.

There is one honest exception, and it should be named in the same place: a security fix that adds size or time is still shipped, because the scan findings number is the one that matters most, and a fix that removes a CRITICAL finding is an improvement even if the image grows. The rule is a default, not a law, and the exception is written down so that it is used deliberately rather than discovered as an excuse.

### The test for this part

No Docker runs in this environment, so no new numbers are claimed here — the measurement is the deliverable, and the numbers come from the next real build. Take the multi-stage image from Part 2 and run the measurement once, cold-cache, on the machine where Docker lives: record the build minutes from the CI runner, the compressed size from the registry, and the Trivy findings by severity, and write all three into the build log with the commit, the base image digest, and the cache state. Then make one deliberate change — strip a package from the final stage, or move a step to the builder — and measure again, cold-cache, the same way. The change counts as an improvement only if it improves at least one number without worsening either of the other two. Then set up the dashboard: a CI step that appends one row per main build — commit, build minutes, compressed size, findings by severity — to a table in the repository, with thresholds that mark a row when build minutes exceed ten, size grows more than ten percent over the last release, or any CRITICAL appears. If the table cannot show which change made the image bigger, the dashboard is a log, not a measurement, and the next part is the one that fixes it.

## Part 16 — The build log as a contract: what a reviewer should demand from a Dockerfile pull request (2026-12-09)

### Fifteen parts of technique end in a question for the reviewer

Fourteen parts of technique — multi-stage builds, caching, pinning, signing, pruning, measuring — and none of them answers the question a reviewer faces when a Dockerfile pull request arrives: how do I know any of this was done? The answer is the build log as a contract. The pull request carries evidence, the reviewer verifies it, and the merge is the signature. The contract is not a document and it is not a meeting. It is the habit, enforced by the pull request template and the pipeline, that a Dockerfile change is not ready to merge until the evidence is attached. A change without evidence is a change whose effect is unknown, and the review should say so, in those words, before it says anything about the diff.

The contract has two sides. The author's side is to provide the evidence: the numbers from Part 15, the reason for the change, and the expected effect, all in the pull request. The reviewer's side is to verify it: to read the numbers before reading the diff, to check them against the build log, and to refuse the change when the evidence is missing. A reviewer who approves a Dockerfile change without the numbers has not reviewed it; they have read it, which is a different and less useful thing. The numbers are the review, in the same way the tests are the review for a code change: the diff says what changed, the numbers say whether it helped.

### The checklist: fifteen parts compressed into a habit

The checklist is the fifteen parts, compressed into the items a reviewer can check in five minutes. It is short on purpose: a checklist that takes an hour is a checklist that will be skipped, and a skipped checklist is worse than none, because it creates the impression that the checking happened. The items are:

1. The base image is pinned by digest, not by tag. A tag moves; a digest does not, and a build that cannot be reproduced is a build that cannot be investigated.
2. The build is multi-stage, and the final stage contains only what the application needs to run. Anything else is size and attack surface the team is shipping for no reason.
3. No secret appears in any layer — not in an environment variable baked into the image, not in a file copied in and deleted in a later layer, not in the build history. A secret in a layer is a secret in the registry.
4. The container runs as a non-root user. A process that runs as root in the container is a process that runs as root on the host if the container escapes, and the escape is the part nobody plans for.
5. The scan gate passed, with the same scanner version as the last build on main. A finding count that drops because the scanner was upgraded is not an improvement; it is a different ruler, and the log should say the scanner changed.
6. The six numbers are recorded — build minutes, compressed image size, scan findings by severity, before and after, measured cold-cache against the last main build. A number without its conditions — cache state, runner size, base image digest — is a rumour, and the log records the conditions alongside the numbers.
7. The cache behaviour is explained: which layers invalidate when the change is made, and why. A change that invalidates the dependency layer on every push has doubled the build time, and the reviewer should see that in the pull request, not in the CI bill.
8. The reason for the change and the effect expected are in the pull request description, in plain words. A Dockerfile change without a reason is a guess, and guesses in production configuration are how a system acquires a base image nobody remembers choosing.

Each item is checkable from the pull request and the build log, and each one names the evidence that proves it. The digest is in the diff. The scan output is linked from CI. The numbers are in the build log. A claim the reviewer cannot check is not evidence, and the reviewer should ask for the evidence rather than approve the claim.

### The template as enforcement, and the reviewer as the rest

A checklist works when it is short, when it is asked at the point of work, and when it is enforced where it can be automated. The pull request template is the point of work: it asks for the six numbers and the reason, as required fields, so the author provides them before the reviewer is involved. The pipeline enforces what can be enforced: the scan gate from Part 5 blocks the merge when a CRITICAL finding appears, and it does so without a human in the loop. The reviewer enforces the rest — the numbers, the cache explanation, the reason — because those cannot be automated, and a human who does not enforce them is a human who has agreed to a contract they do not intend to keep.

There is a failure mode to name here, because it is the one that kills checklists: the checklist that is checked without being read. The author who ticks every box and attaches no numbers has complied with the form and violated the contract, and the reviewer who accepts the ticks has done the same. The defence is the same as for the scan gate: the evidence must be in the pull request, not the tick. A reviewer who cannot find the six numbers in the build log should ask for them, even when every box is ticked, and especially then.

### Trade-offs, decided knowingly

The contract does not forbid trade-offs; it forbids silent ones. A change that grows the image by 20 MB and removes a CRITICAL finding is a change the reviewer can approve, with the numbers in front of them, in the pull request, as a decision with a reason. A change that cuts the build time by removing a scan step is a change the reviewer must refuse, because the scan findings number is no longer measured, and an unmeasured number is not zero — it is unknown, and unknown is worse than bad, because bad can be fixed and unknown cannot be seen. The strict rule from Part 15 — an improvement improves at least one number without worsening either of the other two — is the default, and the security exception is the named exception, and both are written down in the repository next to the Dockerfile, so that the exception is used deliberately rather than discovered as an excuse.

What the contract does not do is make a bad Dockerfile good. It makes the quality visible, and visible quality is what gets fixed. A Dockerfile that passes the checklist and is still slow is a Dockerfile whose numbers say so, in the build log, where the next person to change it will see them. The checklist turns fourteen parts of technique into a habit, and the habit turns the build log from a record of what happened into a contract about what must happen before the next change ships.

### The test for this part

No Docker runs in this environment, so no new numbers are claimed here — the checklist is the deliverable, and the numbers come from the next real build. Take a real Dockerfile pull request, past or present, and apply the checklist to it: find one item it fails, and write down what evidence would have made it pass. Then write the pull request template — the six numbers and the reason as required fields, the eight checklist items as the reviewer's list — and open a test pull request to confirm the template renders. Then take the build log from Part 15 and confirm it answers the reviewer's question for that pull request: which commit, which numbers, which conditions. If the log cannot show which change made the image bigger, the log is a record, not a contract, and the next part is the one that fixes it.

## Part 17 — The base image decision: slim vs distroless vs scratch, and how to choose without cargo-culting (2026-12-10)

Every multi-stage Dockerfile ends with the same question, and it is usually answered by copying whatever the last project used. The final stage needs a base image, and the choice is between three honest options — slim, distroless, and scratch — plus the full image that nobody should ship to production. The choice matters because it decides two things at once: what is in the image when it runs, and what the team can do when it breaks. A base image chosen without thinking about both is a base image that will be regretted in exactly one of those two moments.

### The question is what the final stage needs, not what is smallest

The decision starts from the runtime's needs, not from a size ranking. A final stage needs, at minimum, the application and whatever it links against. Beyond that, the list is short: a shell, a package manager, a C library, CA certificates for TLS, timezone data, and a non-root user. Each candidate supplies a different subset, and the right choice is the one whose subset matches the application's list — no more, no less. The smallest image is not the goal; the goal is the image that contains what the application needs and nothing it does not, because everything extra is size and attack surface the team is shipping for no reason, and everything missing is a failure the team discovers in production.

Slim is the full Debian userland with the documentation and the rarely used packages removed: a shell, a package manager, a C library, certificates, timezone data, and the ability to install anything else at runtime. It is the biggest of the three, and the easiest to work with. It is right when the team needs to debug inside the container — a shell to inspect a running process, a package manager to install a diagnostic tool, the ability to run a command that was not in the image when it was built. It is also right when the application needs something at runtime that cannot be decided at build time. It is wrong when it is chosen "just in case", because "just in case" is how an image acquires a package manager in production, and a package manager in production is an attacker installing what they want, in the container, after the breach.

### Distroless: the runtime and nothing else

Distroless is the opposite bet: the language runtime, the C library it needs, CA certificates, timezone data, and a non-root user — and no shell, no package manager, nothing to run that was not in the image when it was built. It is smaller than slim, and it is safer in the specific sense that there is less in it to attack and nothing in it to use after an attack: an attacker who gets code execution in a distroless container has no shell to explore with, and no package manager to install with. That safety is real, and it is the reason distroless exists.

It is right when the application is self-contained — a statically linked binary, a Node or Python application with no native dependencies that need a shell, a service whose failure modes are all visible in its logs. It is wrong when the team debugs by shelling into the container, because there is no shell to shell into, and the debugging story has to change first: the logs must be good enough, the health endpoint must say enough, and the team must be willing to debug from the outside. A team that adopts distroless without changing how it debugs will spend its first incident staring at a container it cannot enter, and will conclude that distroless is the problem, when the problem is that the observability the image removed was never replaced by anything else. That is a decision about the team's habits, not about the image, and it should be made as one.

### Scratch: literally nothing, and the team supplies the rest

Scratch is not an image at all; it is the absence of one. The final stage starts empty, and the team copies in exactly what the application needs: the binary, the CA certificates, the timezone data if the application reads local times, a passwd file if the application needs a user. Nothing else exists. It is the smallest possible image, and the most demanding, because every dependency the application has on its environment is now the team's explicit responsibility. A Go binary that is truly static runs beautifully on scratch. A binary that links dynamically against a C library fails, because there is no C library. An application that makes HTTPS requests fails, because there are no CA certificates — the most common scratch mistake, and the one that produces a TLS error in production that looks like a network problem and is actually a missing file.

Scratch is right when the application is a static binary with no environment dependencies beyond certificates, and when the team has verified that, rather than assumed it. It is wrong as a default, and wrong as a boast: an image that is small because it is missing something the application needs is not minimal, it is broken, and the size number in the build log will look excellent right up until the first real request.

### How to choose without cargo-culting

The choice is made by measuring, not by arguing. Build the same application on all three, with the same Dockerfile structure and the same digest-pinned versions, and record the Part 15 numbers for each: compressed size, scan findings by severity, and the build minutes. Then add the number the size table does not show: the debugging story. Can the on-call engineer inspect a failing container? Can they run the diagnostic command they will need at 2 a.m.? Is the answer in the logs, or does it require a shell? The decision is the table plus that answer, written in the pull request, with the reason — and the reason is the part that matters, because the next person to change the Dockerfile needs to know why this base was chosen, not only that it was.

There are two mistakes to name, because both are common. The first is choosing by reputation: distroless because it is fashionable, scratch because it is smallest, slim because it is familiar. A choice made by reputation is a choice that cannot be defended when it breaks, and a choice that cannot be defended will be reverted at the first incident, without anyone learning anything. The second is choosing once and never revisiting it: the application that needed a shell last year may not need one now, and the base image that was right for the first version may be wrong for the fifth. The base image is a decision the team revisits when the application changes, and the revisit is a pull request with the numbers, like any other.

### The test for this part

No Docker runs in this environment, so no new numbers are claimed here — the comparison is the deliverable, and the numbers come from the next real build. Take the application's final stage and build it on slim, on distroless, and on scratch, with the same pinned versions, and record the three sizes and the three scan results in the build log. Then, for each one, write down the debugging story: what the on-call engineer does when the container fails to start, and whether that story needs a shell. Then choose, and write the reason in the pull request, alongside the numbers — and if the reason is "because the last project used it", the choice is not made yet. If the scratch build fails on TLS, the image was missing its certificates, and the failure is the lesson: scratch supplies nothing, and nothing includes the things the application silently assumed were there.

## Part 18 — Keeping the base image fresh (2026-12-11)

Part 17 chose a base image; this part keeps the choice honest. A base image is a snapshot of an operating system on the day it was built, and the world does not stop patching on that day. A pinned digest that never moves accumulates unpatched vulnerabilities, quietly, in an image that still passes every test because the tests never look at the base layer. Freshness is not a chore for a quiet Friday — it is a trigger, a rebuild, and a record, run the same way every time.

### Patch cadence: rebuild on the digest, not on the calendar

The base image moves when its maintainers publish a new digest, and the rebuild should follow the digest, not a calendar. Pin the digest — never a floating tag — and watch for the digest changing: a Dependabot or Renovate alert, a scheduled check that compares the pinned digest against the registry, or a rebuild pipeline that runs weekly and reports whether the digest moved. The cadence is then a property of the upstream, not of the team's memory: if the maintainers ship a patch on a Tuesday, the rebuild happens on the Tuesday, and if nothing ships for a month, nothing is rebuilt. A calendar rebuild that rebuilds an unchanged image wastes build minutes and teaches the team to ignore the pipeline; a digest-triggered rebuild only runs when there is something to do.

Three triggers, and only three, start a base-image rebuild: the base digest moved, an application dependency changed, or a vulnerability was found in the image. A rebuild for any other reason — "it has been a while", "someone touched the Dockerfile" — is a rebuild without a cause, and a rebuild without a cause is how an unrelated change slips into production inside a patch.

### The digest that moved: record it, diff it, scan it

Every rebuild records the old digest and the new digest in the build log, next to the reason it ran. The pair is the audit trail: when a container misbehaves next week, the first question is whether the base changed, and the log answers it in one line. Then diff the package lists — the old image's installed packages against the new one's — and read the diff before the image ships. Most digests move by a handful of patched packages; a diff that adds or removes a package, or jumps a version by more than a patch, is a change worth a second look, not a routine patch.

Then re-run the scan gate from Part 6, against the new image, before it is tagged for production. The scan is the point of the exercise: a rebuilt image that is not re-scanned is a fresh image with unknown contents. If the scan finds a new vulnerability introduced by the patch itself — it happens, usually in a library the base added — the rebuild is held, the finding is recorded, and the team decides: ship with the finding documented, or wait for the next upstream patch. Either way, the decision is written down, not discovered in the next audit.

### The two failure modes

A base image fails in two opposite ways. The first is staleness: the digest is pinned, the watch is broken or never set up, and the image quietly ages past a critical patch. The defence is automation — the digest check runs whether or not anyone remembers it — and a staleness alert: if no rebuild has happened in thirty days, the pipeline says so, loudly, because a base image that has not moved in thirty days is either unusually stable or unwatched, and the second is more likely. The second failure mode is the floating tag: the Dockerfile says `python:3.12-slim`, the tag moves under the team, and two builds from the same commit produce different images. The defence is the pin itself, and a reproducibility check in the pipeline: build the same commit twice and confirm the digests match. A floating tag that moves silently breaks reproducibility, and a broken reproducibility check is how the team finds out — in CI, not in production.

### The test for this part

Take the application's final stage and pin its base image to a digest. Simulate a new upstream digest — rebuild with the next patch digest, or with a digest recorded from a later build — and confirm the rebuild runs, the scan gate runs against the new image, and the build log records both digests and the reason. Then check the failure modes: rebuild the same commit twice and confirm the digests match, proving the pin holds; then change the tag to a floating one and confirm the reproducibility check fails. Finally, leave the pinned digest untouched for a simulated thirty days and confirm the staleness alert fires. If a digest can move without a record, the freshness process is a habit, not a system — and habits are what stop working first.
## Part 19 — The image you ship vs the image you test (2026-12-12)

Every multi-stage build in this file has quietly produced two images: the test image, with its test runner, fixtures, and debug tools, and the ship image, with only the application. Part 15 measured the build; Part 18 kept the base fresh; neither asked the question that matters most — whether the tests passed against the thing that actually ships. A suite that is green against the test image and never run against the ship image has verified a different artefact, and the differences between the two are exactly the places production breaks: a missing package, a different user, an environment variable the test image sets and the ship image does not.

### One Dockerfile, two targets, one truth

The discipline is a single Dockerfile with two targets that share the same base layers: a `test` stage that adds the test dependencies on top of the application stage, and a `final` stage that copies only the application. The test stage is never shipped and the final stage is never tested in the full suite — but the final stage is smoke-tested, every time, with the same smoke test that runs against the test image. The smoke test is small on purpose: the process starts, the health endpoint answers, and one real request completes. It is not the suite; it is the proof that the suite's subject and the shipped artefact are the same application.

What the smoke test catches is the class of failure the suite cannot see. A dependency the code imports but the final stage does not install. A file the application reads at startup that the test stage copies in as a fixture and the final stage never receives. A default the test image sets in its environment and the ship image leaves unset, so the application starts in one and crashes in the other. Each of these has shipped, in real systems, behind a green suite — because the suite ran against the image that had everything, and production ran the image that did not.

### Keeping the test image honest

The test image has the opposite failure mode: it can pass tests the ship image would fail, not because of what is missing, but because of what is extra. A test that shells out to a debug tool, reads a fixture only the test stage contains, or depends on a package that is a test dependency and nothing else will pass in the test image and never run in production — which is fine, until the day someone runs the suite against the ship image and discovers half of it was testing the test image. The rule is simple to state and worth enforcing in review: a test may use the test image's extras to set up and assert, but the behaviour it asserts must be behaviour the ship image has. A test that cannot run against the final image's code is a test of the harness, and it belongs in the harness's own suite.

Two checks keep both images honest, and both belong in the pipeline. First, diff the installed packages of the two images and confirm the difference is exactly the test dependencies — nothing the application needs, nothing unexplained. Second, run the smoke test against the final image on every build, not just when the Dockerfile changes: the Dockerfile is not the only thing that decides what ships, and a dependency change can move a package from one stage to the other without touching it.

### The test for this part

Build both targets from the same Dockerfile and run the full suite against the test image, then the smoke test against the final image, and confirm both pass. Then break the ship image on purpose: remove a runtime dependency from the final stage, and confirm the smoke test fails while the suite stays green — that is the gap this part exists to close. Then break the test image the other way: add a test that depends on a test-only tool, and confirm it passes in the test image and is marked as harness-only, not as application behaviour. Finally, diff the two images' package lists and confirm the difference is exactly the test dependencies. If the suite can go green while the ship image cannot start, the pipeline is testing the wrong artefact.

## Part 20 — The runbook for a broken build (2026-12-13)

Parts 1–19 built the pipeline; this part is for the evening it goes red. A broken build at 5pm is not primarily a technical problem — it is a decision problem under time pressure, and the decisions are predictable enough to write down in advance. The runbook is short, lives with the pipeline definition, and answers three questions in order: is it the code, is it the pipeline, and does anything need to ship tonight.

### First, classify — do not fix

The first step is classification, not repair. Read the failing stage name before the log: a test failure, a scan-gate failure, a build failure, and a push failure are four different incidents wearing one red tick. A test failure on the change under review is the pipeline working; the fix belongs to the author, tomorrow if need be. A scan failure on an unchanged base is Part 18's staleness arriving as an alarm. A build failure with no code change — a registry timeout, a cache miss that became a network error, a base digest that no longer resolves — is pipeline breakage, and the runbook says so plainly, because the most expensive 5pm mistake is a team debugging application code for an infrastructure fault.

Classification has a time box: ten minutes to name the failing stage and whether the same commit built green before. Re-running the pipeline once is part of classification — a flake that passes on re-run is recorded as a flake, with the stage named, not celebrated and forgotten. A second re-run without a hypothesis is not classification; it is gambling, and the runbook forbids it.

### Ship, hold, or roll back

Only after classification comes the shipping decision, and it is made against rules written when nobody was tired. If the failure is in the change and the change is not urgent, it holds until morning — no exceptions negotiated at 5pm. If production is broken and the fix is the change that will not build, the rollback of the last deploy is the first move, not a heroic pipeline repair: restore service from the previous digest (Part 16's log names it), then fix the build with the pressure off. If the pipeline itself is broken and a release must ship, the runbook names the manual path — build locally from the pinned Dockerfile, smoke-test the final image (Part 19), push by digest, record it in the build log by hand — and names who may authorise it. A manual path invented during the incident will skip the smoke test; a manual path written in advance will not.

Whatever was decided is written in the build log the same evening: failing stage, classification, decision, and who made it. The next morning's fix starts from that record, not from memory. A runbook that is used and not updated is worse than none, so the morning fix includes one line: what the runbook got wrong.

### The test for this part

Break the build four ways — a failing test, a scan finding, an unresolvable base digest, a registry push failure — and walk the runbook for each, timed: classification inside ten minutes, correct stage named, shipping decision taken from the written rules without negotiation. Then simulate the urgent case: production broken, fix unbuildable, and confirm the rollback from the previous digest happens before any pipeline repair is attempted. Finally, run the manual path once, end to end, on a quiet day, including the smoke test and the hand-written log entry. If the runbook cannot be followed by the person on call without its author in the room, it is a memoir, not a runbook.

## Part 21 — Signing the image: provenance (2026-12-14)

Parts 15–20 measured the build, kept the base fresh, separated the ship image from the test image, and wrote the runbook for a broken build. All of them assume the image in the registry is the image the pipeline built. Signing is how that assumption becomes a check: the pipeline signs the digest it pushed, deployment verifies the signature before running anything, and an image that arrived by any other route — a laptop push, a compromised registry account, a manual path that skipped its steps — does not run, however plausible its tag looks.

### Sign the digest, verify at deploy

The signature covers the digest, never the tag. A tag is a movable label; signing it signs whatever it points at today. The pipeline signs the exact digest from Part 16's build log, and the deploy step verifies three things before starting the container: the signature is valid, the signer is this pipeline's identity and not merely some key the registry accepts, and the digest being deployed is the digest that was signed. Provenance rides with the signature: which commit, which pipeline run, which base digest — the same facts the build log records, now attached to the artefact itself so they can be checked by someone who was not watching the build.

The manual path from Part 20 is where signing earns its keep. That path exists for the evening the pipeline is down, and it must still produce a signed image — with a named human signer, recorded in the log — or deployment refuses it. A manual path that bypasses signing is a standing invitation to use it for convenience, and the first unsigned image that runs makes every signature after it decorative.

### The test for this part

Push an image through the pipeline and confirm deployment verifies signature, signer, and digest before starting it. Then break it three ways: push the same tag pointing at a different digest and confirm verification fails on the digest; sign with a different identity and confirm it fails on the signer; deploy an unsigned image and confirm it is refused, not warned about. Finally, walk the manual path and confirm it produces a signed image with the human signer named, and that the provenance answers commit, run, and base digest without opening the build log. If an unsigned image can run with a warning, signing is a label; the refusal is the feature.

## Part 22 — The registry as a system of record (2026-12-15)

Parts 16 and 21 made the registry hold the evidence: the build log names the digest, the signature proves the pipeline built it. That only works while the digest still exists. Registries fill up, someone enables a retention policy to control cost, and the first thing garbage collection deletes is the old, untagged, unglamorous image that Part 20's rollback needs at 5pm on a Friday. Retention is therefore a design decision with a rollback requirement attached, not a storage setting someone toggles when the bill arrives.

### What must never be deleted

Three classes of image are records, not clutter. The digest currently running in production, and the digest before it, because rollback (Part 20) restores the previous digest and a rollback target that was collected is a runbook step that fails when invoked. Any digest named in a build log inside the audit window, because provenance (Part 21) that points at a deleted artefact proves nothing. And the base images pinned by digest for builds still supported, because a rebuild that cannot resolve its base is the broken-build runbook's third failure mode, self-inflicted. Everything else — untagged layers from failed builds, superseded tags beyond the retention window, cache images past their pruning policy (Part 13) — is fair game, and deleting it is what keeps the registry affordable enough that nobody reaches for a blunt policy.

The mechanism matters as much as the rule. Retention runs on tags and age; protection runs on digests and references. A policy that keeps "the last ten tags" can still collect the running digest if it was deployed by digest and its tag moved on — which is exactly how Parts 16 and 21 say deployment should work. So the protection list is generated from the same sources that name digests elsewhere: the deployment record, the build log, the pinned bases in the Dockerfiles. Garbage collection then deletes what is old and unreferenced, and reports what it deleted, so a missing digest is a queryable event rather than a surprise.

### The test for this part

List the digests that must survive — running, previous, build-logged inside the audit window, pinned bases — and confirm each is protected by digest, not by a tag that could move. Run retention in report-only mode and confirm it proposes deleting only unreferenced, out-of-window images, then check the rollback drill from Part 20 still resolves the previous digest after a real collection run. Finally, delete a tag that points at the running digest and confirm the digest survives. If retention can delete what rollback needs, the registry is a cache with delusions of record; if nothing is ever deleted, the bill will eventually make the decision badly and all at once.

## Part 23 — The build cache as a shared service (2026-12-16)

Parts 12 to 14 treated the registry cache as a speed-up with a pruning policy. Shared across a team and across CI runners, it becomes something else: a service that other people's builds trust. A cache hit means "someone built this layer before and you may reuse it", and the build does not re-check the work. That trust is the point — it is also the risk. Whoever can write to the cache can decide what ends up in images built by everyone who reads from it, without ever touching a Dockerfile or passing a review.

### Write access is release access

So cache write permission is granted like release permission, not like storage. CI identities write; developer laptops read, or write only to a namespace no release build reads. Cache entries are keyed by content — the inputs that produced the layer — and a release build that imports cache records which cache, and whose entry, it trusted, in the same build log Part 16 already keeps. Signing (Part 21) still verifies the final image, but a poisoned layer inside a correctly signed image is signed poison: provenance says the pipeline built it, and it did, from inputs it should not have trusted. The defence is upstream — restrict writers, separate the cache release builds read from the cache experiments write, and treat a cache miss on a release build as normal rather than a reason to widen trust to make it hit.

The economics cut the same way. A shared cache that nobody may write to safely is still worth having for base layers and dependency installs, which are most of the minutes. The layers that must never come from a shared cache are the ones carrying secrets, generated credentials, or customer data — those are built fresh or not at all, and Part 13's invalidation rules already say why they change often enough that caching them buys little.

### The test for this part

List who can write each cache namespace a release build reads, and confirm every writer is a CI identity with release-grade protection. Plant a wrong layer in a writable namespace, run a release build that would import it, and confirm it either refuses or the build log names the untrusted source plainly. Then revoke a writer and confirm builds still succeed, slower. Finally, check that no layer containing a secret is ever exported to the shared cache. If a laptop can poison a release image through the cache, the cache is a side door around review; if only the pipeline writes and the log says what was trusted, it is the speed-up Parts 12 to 14 intended.

## Part 24 — Multi-stage builds for compiled languages (2026-12-17)

Compiled languages are where multi-stage builds earn their keep, because the builder and the runtime want almost nothing in common. The builder needs a compiler, headers, build tools, and the full dependency tree; the runtime needs the binary, its shared libraries, and as little else as possible. Shipping the builder stage means shipping a compiler to production — larger pulls, slower cold starts, and a ready-made toolkit for anyone who gets a shell. The split is the whole point: build in a fat stage, copy the artefact into a thin one, and let everything else stay behind.

### Static where you can, explicit where you cannot

The cleanest version is a static binary: build with CGO disabled in Go, or a musl target in Rust, and the runtime stage can be scratch or distroless — no shell, no package manager, nothing to patch but the binary itself. Where static linking is not realistic, the runtime stage must name its shared libraries explicitly rather than inheriting them by copying broad directories; a binary that runs in the builder and fails in the runtime with a missing library is the classic symptom, and it should fail in CI, not on the first deploy. Copy the artefact and its declared dependencies, run as a non-root user, and keep the entrypoint the binary itself rather than a shell wrapper that swallows signals.

Cache behaviour differs from interpreted builds too. Dependency compilation is the expensive layer, so the manifest-first ordering from earlier parts matters more, not less: copy the lockfile, build dependencies, then copy source, so a source-only change does not recompile the world. Build cache mounts for the compiler's own cache directory speed this further, with the trust rules from Part 23 applying unchanged — a shared compiler cache is still a shared cache.

### The test for this part

Build the image and confirm the runtime stage contains no compiler, shell, or package manager, and that the binary starts as non-root and handles SIGTERM directly. Remove one declared shared library and confirm CI fails at build or smoke-test time, not in production. Touch one source file and confirm the dependency layer is reused from cache. Finally, compare the runtime image size against the builder stage and record both numbers; if they are close, the split is decorative. If the production image can compile code, the builder leaked; if it can only run the artefact, the split is doing its job.

## Part 25 — Image signing and provenance (2026-12-18)

Everything in this file so far proves an image was built well; none of it proves the image running in production is the one the pipeline built. Between the registry push and the deploy, an image is just a name and a digest, and anyone or anything that can push to the registry can put different bytes behind that name. Signing closes the gap: the pipeline signs the image digest at build time, and the deploy path verifies the signature before running it, so "came from our pipeline" becomes a checkable fact instead of a hope based on who had credentials.

### Sign the digest, verify at the gate

The signature must cover the digest, not the tag, because tags move and digests do not — signing `app:latest` signs a pointer, and the pointer can be re-aimed after signing. Keyless signing tied to the pipeline's workload identity removes the long-lived private key that otherwise becomes the most valuable secret in the organisation; the signature then attests that a specific workflow in a specific repository produced this digest, which is exactly the claim the deploy gate wants to check. Provenance attestation goes one step further and records how the image was built — source commit, builder, build parameters — signed the same way, so an auditor can answer "what is in production and where did it come from" from the artefact itself rather than from build logs that may have rotated away.

Verification has to live where it cannot be skipped: admission control in the cluster, or the deploy step itself, refusing unsigned or wrongly-signed digests by default. A verify step that only warns is documentation, not a gate, and the first incident will reveal it was never enforced. The failure mode to plan for is the legitimate emergency — a hand-built hotfix image during an outage — which needs a break-glass path that is explicit, logged, and rare, rather than a quiet habit of bypassing the gate whenever the pipeline is slow. Base images belong in the same story: verifying the runtime base digest from Part 17's freshness work means the chain of trust starts before the first line of the Dockerfile, not after it.

### The test for this part

Push an unsigned image to the registry and confirm the deploy path refuses it. Re-tag a signed digest under a new name and confirm verification still passes, because the digest is what was signed; then push different bytes under the signed tag and confirm verification fails. Read the provenance attestation for the running image and confirm it names the source commit that is actually deployed. Finally, exercise the break-glass path once and confirm it leaves an audit record a human will see. If an unsigned image can reach production by any route, signing is decoration; if the gate checks the digest every time, the registry stops being a trust boundary you hope about.

## Part 26 — SBOMs: listing what is inside (2026-12-19)

Part 25 proved an image came from the pipeline; it says nothing about what is inside it. When a vulnerability is disclosed in a library, the first question is "which of our images contain it, and which version" — and without an inventory, answering means pulling and scanning every image while the clock runs. An SBOM, a software bill of materials, is that inventory: a machine-readable list of every package in the image with versions and identifiers, generated at build time and attached to the image digest alongside the signature and provenance from Part 25. The list turns a fleet-wide emergency into a query.

### Generate at build, attach to the digest, query on disclosure

The SBOM must be generated from the final image, not from the lockfile, because the image contains more than the application: the base image's OS packages, the runtime, anything the multi-stage copy dragged in. A lockfile-derived list misses exactly the layers nobody remembers installing. Generation belongs in the pipeline after the final stage is assembled, in a standard format (SPDX or CycloneDX) so scanners and auditors can consume it without bespoke parsing, and it is attached to the digest as a signed attestation — an unsigned SBOM is a claim anyone can edit, and a tag-attached one can be re-pointed at different bytes, the same trap Part 25 closed for signatures.

Keeping the list honest is the ongoing work. An SBOM generated once and never regenerated describes an image that no longer exists, so generation is part of every build, not a release ceremony. The disclosure workflow is the payoff to rehearse: given a package name and affected versions, query the SBOMs of everything currently deployed and get the affected digests in minutes, then rebuild those from the freshness process in Part 18. The SBOM also feeds the scan gate from earlier parts — scanning the inventory is faster and more complete than scanning the filesystem — but it does not replace the scan, because the inventory is only as truthful as the generator that produced it.

### The test for this part

Pick a package known to be in the runtime image only via the base layer and confirm it appears in the SBOM with the correct version; if only application dependencies are listed, the generator read the lockfile, not the image. Verify the SBOM attestation against the deployed digest and confirm a re-tagged different image fails the check. Run the disclosure drill: name a package, produce the list of deployed digests containing it, and time it — minutes is the standard, an afternoon of pulling images means the inventory is not queryable. Finally, rebuild with one dependency bumped and confirm the SBOM diff shows exactly that change. If the list cannot answer "are we affected" faster than scanning everything, it is paperwork; if it can, it is the cheapest incident response the pipeline owns.

## Part 27 — Image promotion: the same digest, never a rebuild (2026-12-20)

The most common way staging stops meaning anything is rebuilding for production. The image that passed tests in staging is rebuilt from the same commit for prod, and everyone assumes the bytes are the same — but the base image moved, a package repository served a newer patch, the build cache was cold, and prod is running an artefact that was never tested anywhere. Promotion closes that gap: build once, test that digest, and move the same digest through environments by re-tagging or by recording it in each environment's deployment manifest. The commit is the source; the digest is the artefact; only the artefact gets promoted.

### Promotion is a pointer move with a paper trail

Mechanically, promotion is small: the registry holds the digest, staging runs it, and promotion updates the production reference to that exact digest — the signature, provenance, and SBOM from Parts 25 and 26 travel with it because they were attached to the digest, not the environment. Configuration is what differs between environments, injected at deploy time, never baked per environment; an image that needs a rebuild to change a setting has configuration in the wrong layer, and every environment-specific build is another untested artefact. The promotion record — who promoted which digest, when, from which staging run, with which test evidence — is the audit trail Part 25's provenance starts and the deploy gate checks: production accepts digests that were promoted, not digests that merely exist.

Rollback becomes the same operation in reverse, which is the quiet payoff. Rolling back is re-pointing production at the previous promoted digest, an artefact already known to run, instead of rebuilding an old commit under today's base images and hoping. Retention follows from that: promoted digests and their attestations are kept for as long as rollback to them is a real option, and the registry pruning from Part 13 must never delete a digest any environment still references or might roll back to.

### The test for this part

Promote a digest from staging to production and confirm the running image digest in both environments is byte-identical, with signature and SBOM verification passing in production without a rebuild. Change an environment setting and confirm no new image was built. Roll back and confirm production returns to the previous digest in minutes, with the promotion record showing both moves. Finally, try to deploy a freshly built, never-promoted digest to production and confirm the gate refuses it. If production can run an artefact staging never saw, promotion is a habit; if only promoted digests deploy, staging evidence actually means something.


## Part 28 — Image retention: what pruning must never touch (2026-12-21)

Part 27 made promotion a pointer move and rollback a re-point; both depend on old digests still existing when they are needed. Retention is the policy that keeps that true without keeping everything forever. Registries grow quietly — every build pushes a digest, every branch leaves artefacts — and the bill or the clutter eventually invites a cleanup. A cleanup that deletes by age alone will eventually delete the digest production is running, the one staging is about to promote, or the last known-good rollback target, and it will do so on a schedule, at night, correctly following the rule someone wrote.

### Keep by reference, expire by policy

The safe rule is reference-based, not age-based. A digest is retained while any environment references it, while it is the current rollback target for any environment, or while a promotion record from Part 27 names it within the rollback window. Everything else — unpromoted branch builds, superseded digests past their window — expires on a stated schedule, and the schedule is the policy: how long unpromoted builds live, how many promoted generations are kept, and who can extend a hold during an incident. Attestations travel with the digest: signature, provenance, and SBOM from Parts 25 and 26 are retained exactly as long as the image they describe, because an image whose SBOM was pruned is an image the disclosure drill can no longer answer for.

Pruning itself needs the same care as a deploy. It runs dry first, listing what would be deleted and why each item qualifies, and the list is reviewable before anything is removed. It never deletes by tag pattern alone, because tags are pointers that move — the digest a tag named yesterday is not the digest it names today. And retention is tested by rollback, not by inspection: the proof that retention works is that last month's promoted digest can still be deployed, verified, and run, not that a policy document says it should exist.

### The test for this part

List every digest any environment references or could roll back to and confirm the retention policy keeps all of them, with their attestations. Run pruning in dry-run mode and confirm nothing referenced, promoted within the window, or under incident hold appears on the deletion list. Deploy the oldest retained promoted digest to a scratch environment and confirm signature and SBOM verification pass. Finally, confirm unpromoted builds older than the stated window are actually gone — retention that keeps everything is not a policy, it is a bill. If rollback depends on an image nobody promised to keep, retention is luck; if references decide what lives, pruning is housekeeping instead of hazard.


## Part 29 — Registry access control: who may push, pull, and promote (2026-12-22)

Parts 25 to 28 assumed the registry contents could be trusted once signing, SBOMs, promotion, and retention were in place. Access control is what makes that assumption hold: if anyone with a leaked token can push over a release tag or pull a private image, the signature checks verify an artefact the wrong person published. The registry is a production system with its own principals, and its permissions deserve the same design as the application's.

### Push, pull, and promote are different powers

The three powers separate cleanly. Pull is the widest: runtimes and developers read images, scoped per repository, with production pull credentials that cannot push anything. Push is narrow: CI identities push build digests to staging repositories, and no human pushes release artefacts by hand, because a hand-pushed image has no build provenance from Part 25 however honest the pusher. Promote is the narrowest: the identity that moves a digest from staging to production under Part 27 is neither the builder nor the runtime, so a compromised CI job cannot promote its own output and a compromised runtime cannot publish. Tokens are short-lived and scoped to one repository and one power; a long-lived, registry-wide token in a CI secret is a standing invitation, and its rotation date belongs in the runbook, not in someone's memory.

Audit closes the loop. Every push, pull of a production digest, promotion, and retention deletion from Part 28 is logged with principal, digest, and time, and the log is reviewed for the shapes that matter: pushes outside CI, pulls from unexpected networks, promotions with no matching staging record. Break-glass access exists — an incident may need a human to pull or pin a digest at 3 a.m. — but it is named, time-boxed, and alarmed, not a shared admin account everyone already knows the password to.

### The test for this part

List every principal that can push, pull, and promote each production repository and confirm the three sets are different, with no human in the push set. Try to push with a runtime pull credential and confirm refusal; try to promote with the CI push identity and confirm refusal. Check token ages and scopes and confirm none is long-lived or registry-wide. Finally, pull a production digest and confirm the audit log names the principal and digest, then confirm a break-glass grant alarms and expires. If one leaked token can publish and promote, the registry is the softest target in the pipeline; if the powers are separated, compromise of any one identity stops at its own boundary.

## Part 30 — The registry as a dependency: outages, mirroring, and deploy behaviour (2026-12-23)

Parts 25 to 29 treated the registry as the trusted home of signed, retained, access-controlled images. It is also a dependency like any other: it can be down, slow, rate-limited, or unreachable from one network while fine from another, and every deploy, scale-up, and rollback in this file quietly assumes it answers. Designing for its absence is what separates a registry outage from a production outage.

### What still works when it does not

The first question is blast radius. Running containers keep running; what breaks is starting new ones — deploys, autoscaling, node replacement, rollback to a digest from Part 28 that is not already on the node. The mitigations layer. Nodes cache pulled images, and the deployment policy states how long a cached digest may be reused, so a short outage delays change rather than stopping service. A mirror or pull-through cache inside the production network serves the digests production actually runs, turning an external outage into a cache hit; the mirror holds promoted digests and their attestations, not the whole registry, and its contents follow the retention policy rather than drifting. Builds queue instead of failing where they can, and CI distinguishes "registry unreachable, retry" from "image invalid, stop", because paging a human for the first and auto-retrying the second are both wrong.

Rate limits are the quiet version of the same failure: anonymous pulls from shared egress addresses exhaust quotas that nobody owned. Authenticated pulls with the scoped credentials from Part 29, plus the mirror, keep production traffic off public limits entirely. The runbook states the degraded modes plainly — deploys paused, scaling limited to cached digests, rollback available to named digests — so an incident starts from known behaviour instead of discovery.

### The test for this part

Block registry access from a staging network and confirm running workloads are unaffected, a scale-up succeeds from cache or mirror, and a deploy of an uncached digest queues with a clear reason rather than failing obscurely. Confirm the mirror serves promoted digests with signature and SBOM verification intact, and that production pulls are authenticated and never anonymous. Finally, read the runbook's degraded-mode list against what the drill actually did and fix whichever disagrees. If a registry outage becomes a production outage by surprise, the dependency was unexamined; if deploys pause and service continues, the registry is infrastructure with a failure mode, not a single point of hope.

## Part 31 — Image promotion across registries: moving digests without rebuilding (2026-12-24)

Part 27 promoted a digest between environments in one registry. Many estates have more than one registry — a build registry, a production registry in another account or cloud, a customer-facing one — and the image must cross between them. The rule that survives the crossing is the same: promote the digest, never rebuild for the destination, because a rebuild is a different image wearing the same tag.

### Copy the manifest, carry the evidence

Promotion copies the manifest and its layers by digest, so the destination holds bit-identical content; tools that retag by pulling and pushing through a workstation can still preserve digests if they copy manifests rather than re-exporting layers, and the promotion job verifies the destination digest equals the source before declaring success. Signatures, SBOMs, and provenance attestations from Parts 25 and 26 travel with the image or are re-verified at the destination — an image that arrives without its evidence arrives as an unknown binary, however trusted the source registry was. Access follows Part 29 in both registries: the promotion identity can read the source and write the destination, and nothing else, and each crossing is audit-logged with both digests and the approving change.

Failure modes are mundane and therefore planned: a partial copy leaves layers without a manifest (harmless, cleaned by retention), a destination outage queues promotion like the registry-dependency behaviour in Part 30, and a digest mismatch stops the line rather than promoting whatever arrived. Retention in Part 28 applies per registry, with the production registry keeping promoted digests longest.

### The test for this part

Promote a digest to a second registry and confirm the destination digest is identical, signature and SBOM verify there, and a deploy from the destination runs the same image. Interrupt a copy midway and confirm no partial image is deployable and the retry completes cleanly. Try to promote with a build-only identity and confirm refusal at the destination. Finally, read the audit log and confirm the crossing names source, destination, digest, and approving change. If crossing registries means rebuilding, environments are running different software under one name; if the digest and its evidence cross intact, promotion is movement, not manufacture.

## Part 32 — Build reproducibility: proving the same source builds the same image (2026-12-25)

Parts 25 to 31 sign, scan, retain, and promote a digest. Reproducibility asks the harder question behind them: if the same source were built again, would it produce that digest? A reproducible build turns the image from an artefact you trust into an artefact you can verify, and it exposes every hidden input — timestamps, floating tags, network fetches — that made two builds of one commit differ.

### Pin every input, normalise every timestamp

The inputs are the usual suspects from earlier parts, now treated as a checklist. Base images pinned by digest (Part 18), dependency lockfiles committed and installed in frozen mode, build tools at stated versions, and no network fetches outside the pinned set — a build that downloads "latest" anything is reproducible only by luck. Timestamps are normalised: source-date-epoch style settings so file mtimes, archive entries, and embedded build dates derive from the commit, not the clock. Ordering is deterministic — sorted file lists, stable archive formats — because a tar that records filesystem order records the builder's mood. Build arguments that vary per environment are named and excluded from the reproducible claim, or the claim is scoped to the inputs that were actually fixed.

Verification is a rebuild, not an assertion: CI rebuilds the release commit in a clean environment and compares digests, and a mismatch is investigated like a failing test, with diffing tools naming which layer and which file diverged. Perfect reproducibility across every toolchain is not always reachable; the honest version states what is proven — same digest on rebuild, or same file contents with named metadata differences — rather than claiming the stronger property.

### The test for this part

Build the release commit twice in clean environments, at different times, and compare digests. Change only the build machine's clock and confirm the digest holds. Introduce an unpinned fetch and confirm the rebuild comparison catches it. Read the provenance attestation from Part 25 and confirm a third party could rebuild from what it states. Finally, scope the claim in writing: which inputs are pinned, which vary, and what equality was actually observed. If rebuilding is a leap of faith, the digest is trusted; if rebuilds compare equal on schedule, the image is verified.

### What I will add next in this file

## 2026-12-26 — Part 33: image size budgets
- Set a budget per image, in the repo, next to the Dockerfile: a number in MB and the reason (pull time on deploy and rollback, registry cost, cold-start on scale-to-zero). A budget without a reason gets raised without thought.
- Enforce it in CI after the build: fail when the image exceeds the budget or grows more than a set percentage over the main-branch size. Growth within budget is fine; unexplained growth is the thing being caught.
- Attribute before trimming: print per-layer sizes (`docker history` or the build cache report) in the CI failure, so the PR author sees which layer grew instead of guessing.
- Trim in order: build tools left in the runtime stage, package-manager caches, test fixtures and docs copied in by a broad `COPY .`, then the base image itself (slim/distroless) — the first three are free, the last changes behaviour.
- Watch the silent growers: a new dependency with native binaries, a model file or dataset copied in "temporarily", debug symbols. Each is legitimate sometimes; the budget just forces the sentence in the PR that says so.
- Revisit the budget when the platform changes (new base, new runtime): lower it to lock in wins, or every saving is slowly spent again.
## 2026-12-27 — Part 34: build secrets and cache mounts
- Build args are not secrets: `ARG` values are visible in image history and metadata. A token passed as a build arg to a published image should be treated as published.
- Use BuildKit secret mounts: `RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci` makes the file available for that step only; it is not committed to any layer. The same pattern covers pip config, NuGet feeds and private registry credentials.
- SSH mounts for private git dependencies: `--mount=type=ssh` forwards the agent for the clone step, so no private key is copied into the build context or the image.
- Multi-stage does not save a leaked secret by itself: a secret copied into the build stage is absent from the final image only if nothing copies it across — but it still sits in the build cache and any pushed intermediate stage. Secret mounts remove the question entirely.
- Cache mounts are the performance twin: `--mount=type=cache,target=/root/.cache/pip` (or the npm/yarn/Go equivalent) keeps the package cache between builds without baking it into a layer, so rebuilds are fast and the image stays lean (Part 33 budget intact).
- Cache mounts need care in CI: the cache lives on the builder, so ephemeral CI runners need cache export/import (Part 12 registry cache) or the mount starts cold every run. Local speed does not automatically mean CI speed.
- Audit what you already published: scan image history and layers for the files that should never ship (`.npmrc`, `.env`, key files) — finding one means rotate the credential first, then fix the Dockerfile.
## 2026-12-28 — Part 35: verifying signatures and attestations at deploy time
- Signing (Part 21) is half the system; verification is where it pays. Decide the admission points first: the deploy pipeline before rollout, and the cluster admission controller as the backstop for anything that bypasses the pipeline.
- Verify identity, not just validity: a valid signature from the wrong builder is a failure. Policy names the expected signer (CI workflow identity, repository, ref) and the expected provenance (built from this repo, this commit), and anything else is rejected.
- Deploy by digest, always: tags move, digests do not. Verification checks a digest, the rollout references that same digest, so what was verified is byte-for-byte what runs. A tag in a deployment manifest quietly reopens the gap signing was meant to close.
- Attestations answer different questions: provenance says where the image came from, an SBOM attestation says what is inside it, a scan attestation says what was checked. Policy can require each separately — provenance for every deploy, SBOM present for audit, scan no older than a set age for production.
- Fail closed, with a usable error: a rejected image must say which check failed, what identity was expected and what was found, and who owns the policy. A bare "verification failed" at deploy time teaches teams to ask for the check to be turned off.
- Exceptions are explicit and expiring: base images from upstream, emergency hotfix builds, a builder migration — each gets a named exception with an expiry date in policy, not a permanent wildcard. Review the exception list like the flag list: old exceptions are unreviewed risk.
- Test the rejection path: push an unsigned or wrongly-signed image to a staging namespace and watch it be refused. A verification gate that has never rejected anything is a gate nobody knows works.
## 2026-12-29 — Part 36: image promotion gates
- Promote the digest, never rebuild: the image tested in staging is promoted to production by digest (Part 35), with environment differences injected as configuration. A rebuild for production produces a different artefact that has passed none of the gates.
- Gates check evidence about this digest: unit and integration tests passed, vulnerability scan within its freshness window, signature and provenance verified, SBOM attached. Evidence keyed to a tag or a branch proves nothing about the bytes being promoted.
- Add a soak condition where it matters: staging ran this digest for a set period without new error signatures or a rollback. Time in staging is evidence no test suite provides; the period is a policy choice per service criticality.
- Separate promotion from deployment: promotion marks a digest as approved for production; deployment rolls it out (canary, blue/green) and can roll back to the previous promoted digest. Conflating them makes "approved" and "running" impossible to reason about during an incident.
- Waivers are explicit, owned and expiring: shipping with a known CVE or a skipped soak needs a named approver, a reason and an expiry recorded with the promotion. A waiver without an expiry becomes the permanent process.
- Record every promotion: digest, from/to environment, gate results, approver or waiver, timestamp. When production misbehaves, the first question is "what changed and who approved it" — the promotion record answers it without archaeology.
- Automate the happy path fully: when all gates pass, promotion needs no human click, so the gate is not a bottleneck teams route around. Humans appear only for waivers, which is exactly where judgement belongs.

## 2026-12-30 — Part 37: rollback drills — practise the way back
- Rollback is a procedure, not a button. Immutable tags and a retained previous digest make the old image addressable; everything else — config, secrets, schema, traffic shifting — is steps a human or pipeline must execute correctly under stress.
- Schema compatibility decides feasibility. Expand-and-contract migrations (additive first, destructive later) keep the previous image runnable against the new schema. A release that drops a column the old code reads has quietly deleted the rollback option.
- Config and secrets roll with the image. If the release changed environment variables or rotated a credential, rolling back the image alone can produce a crash-looping old version. Version config with the release and drill restoring both together.
- Drill it on a schedule, timed: deploy a known-bad canary to staging (or a small production slice), roll back, and record minutes from decision to healthy. The number, and where the minutes went, is the deliverable — not the reassurance.
- Keep the previous release warm where it matters: retained digests in the registry, the old task definition or deployment manifest still applicable, and cache-warm enough that rollback is not also a cold-start event.
- Decide rollback vs fix-forward in advance, per failure class: data corruption and security regressions roll back immediately; cosmetic defects fix forward. Arguing the philosophy mid-incident costs the minutes the drill saved.
- After any real rollback, the drill gets an update: what surprised you becomes a checklist line. A rollback path that is never revised after use decays back into folklore.
## 2026-12-31 — Part 38: image retention and garbage collection
- Retain by role, not by age alone: the current production digest, the previous promoted digest (the rollback target, Part 37), and anything a promotion record (Part 36) references are keepers regardless of age. Age-based rules apply to everything else — staging builds, PR images, experiments.
- Tags are pointers, digests are the artefact: deleting a tag does not free the layers, and keeping a tag does not protect a digest once another tag moves. Retention policy must name digests (or the records that reference them), or cleanup will eventually delete the exact image a rollback needs.
- Protect referenced digests mechanically: before any GC run, collect digests referenced by live deployments, promotion records and rollback plans, and exclude them by construction. A retention script that relies on a human remembering the exception list will fail on the busiest week.
- Separate cache from images: build-cache artefacts (Part 12 registry cache) have their own retention — generous while builds are frequent, pruned when branches die. Mixing cache and release images under one policy either starves builds or hoards releases.
- Mind shared layers: storage cost is in unique layers, so deleting ten similar images may free almost nothing while one old base-image lineage holds gigabytes. Measure what GC actually reclaimed; if the number disappoints, the base image history is usually why.
- Dry-run, report, then delete: every cleanup run first lists candidates with the rule that selected each, and the list is reviewable before anything is removed. Deletion is irreversible in exactly the way rollback is not.
- Keep the audit trail: what was deleted, when, by which rule, and what was explicitly protected. When someone asks "where did that image go", the answer should be a log line, not archaeology.

## 2027-01-01 — Part 39: multi-service builds — shared bases, parallel stages, one cache
- When one repo builds several services, share the base stages (toolchain, dependency install) and branch late: each service target adds only its own code and runtime stage. Shared early stages build once and cache once.
- Build targets in parallel with BuildKit (bake or multiple --target builds): independent service stages run concurrently, but cap parallelism where builders are small — five parallel npm installs can starve each other and look slower than serial.
- Cache keys must not cross-contaminate: a shared dependency stage keyed on the lockfile is safe to share; a stage that copies the whole repo before installing dependencies invalidates every service on any file change.
- Tag and promote per service, not per repo: services deploy on different cadences, so each image gets its own version/digest record even though they were built together. One repo tag for all services forces lockstep releases nobody wanted.
- Keep a build matrix honest: list which services a change actually affects (path filters) and build only those in PR checks, but build everything on main so a missed filter is caught before release, not during it.
- Shared bases are a coupling point: bumping the base image rebuilds and re-scans every service at once. Schedule base bumps deliberately (Part 18) and expect the full matrix to go red together when it breaks.
- Record per-service build time and cache hit rate separately; the average hides the one service whose Dockerfile copies too much and never hits cache.
## 2027-01-02 — Part 40: build provenance per image
- Provenance answers "what built this image, from what source, with what materials" — and in a multi-service repo the answer differs per service, so each image carries its own attestation. One attestation for the whole release cannot say which commit built which service when path filters skipped half of them.
- Record the minimum that makes the attestation useful: source repository and commit, builder identity, build parameters that affect output (target, base image digest), and the digest of the image produced. Timestamps alone prove nothing.
- Attach provenance at build time (BuildKit attestations or your registry's equivalent), keyed by image digest, not by tag. Tags move; the attestation must follow the exact bytes that were promoted.
- Shared base stages appear in every service's provenance as a material: when a base image is found vulnerable, provenance is how you list every service image that consumed it, instead of rebuilding the world on suspicion.
- Verify at promotion, not just at build: the promotion gate checks that an attestation exists for the digest, names the expected repository and builder, and matches the commit being released. Provenance nobody checks is decoration.
- Keep the signing identity boring and narrow: one builder identity per pipeline, short-lived credentials, no developer laptops signing release images. The attestation is only as trustworthy as who could produce it.
- Measure coverage: percentage of promoted digests with verified provenance, per service. A multi-service release where two of five images lack attestations is the normal failure, and only the per-service number shows it.
- Next: Part 41 — SBOMs per service: generating, storing and diffing them.
