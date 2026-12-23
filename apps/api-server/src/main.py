from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from src.database import Base, engine
from src.gateways import ws_gateway
from src.modules import admin, auth, exams, media, proctoring, sessions


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    media.ensure_bucket_exists()
    yield


app = FastAPI(title="AI Online Proctoring API Server", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(exams.router)
app.include_router(sessions.router)
app.include_router(proctoring.router)
app.include_router(media.router)
app.include_router(admin.router)
app.include_router(ws_gateway.router)


@app.get("/health")
@app.get("/api/health")
async def health():
    return {"status": "ok", "service": "api-server"}
