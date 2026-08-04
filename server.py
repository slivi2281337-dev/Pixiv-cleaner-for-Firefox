"""Local-only HTTP bridge for PixAI Tagger.

The server accepts image bytes from the Firefox extension and never downloads
or uploads Pixiv artwork itself. It listens only on 127.0.0.1.
"""

from __future__ import annotations

import asyncio
import base64
import io
import os
import sys
from contextlib import asynccontextmanager, nullcontext
from pathlib import Path
from typing import Any

import torch
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from PIL import Image

MODEL_DIR = Path(os.environ.get("PIXIV_CLEANER_MODEL_DIR", Path(__file__).parent / "model"))
sys.path.insert(0, str(MODEL_DIR))
from handler import EndpointHandler, pil_to_rgb  # noqa: E402


class ClassifyRequest(BaseModel):
    image: str
    blocked_tags: list[str] = []


class Tagger:
    handler: EndpointHandler | None = None
    batch_size = 8

    def __init__(self) -> None:
        self._waiting: list[tuple[str, list[str], asyncio.Future[dict[str, Any]]]] = []
        self._worker: asyncio.Task[None] | None = None

    def load(self) -> None:
        self.handler = EndpointHandler(str(MODEL_DIR))

    def _decode_results(self, probabilities: torch.Tensor, blocked_tags: list[str]) -> dict[str, Any]:
        assert self.handler is not None
        handler = self.handler
        general_indices = (probabilities[: handler.gen_tag_count] > handler.default_general_threshold).nonzero(as_tuple=True)[0]
        character_indices = (probabilities[handler.gen_tag_count :] > handler.default_character_threshold).nonzero(as_tuple=True)[0] + handler.gen_tag_count
        general_tags = [handler.index_to_tag_map[index.item()] for index in general_indices.cpu()]
        characters = [handler.index_to_tag_map[index.item()] for index in character_indices.cpu()]
        if blocked_tags:
            denied = [tag.lower().replace("_", " ") for tag in blocked_tags]
            matches = lambda tag: any(denied_tag in tag.lower().replace("_", " ") for denied_tag in denied)
            general_tags = [tag for tag in general_tags if matches(tag)]
            characters = [tag for tag in characters if matches(tag)]
        return {
            "feature": general_tags,
            "character": characters,
            "ip": sorted({ip for tag in characters for ip in handler.character_ip_mapping.get(tag, [])}),
        }

    def _classify_batch_sync(self, encoded_images: list[str], blocked_tag_sets: list[list[str]]) -> list[dict[str, Any]]:
        if self.handler is None:
            raise RuntimeError("Model is not loaded")
        handler = self.handler
        images = []
        for encoded in encoded_images:
            image = Image.open(io.BytesIO(base64.b64decode(encoded)))
            image.load()
            images.append(pil_to_rgb(image))
        tensors = torch.stack([handler.transform(image) for image in images])
        if handler.device == "cuda":
            tensors = tensors.pin_memory().to(handler.device, non_blocking=True)
        else:
            tensors = tensors.to(handler.device)
        amp_context = torch.autocast(device_type="cuda", dtype=torch.float16) if handler.device == "cuda" else nullcontext()
        with torch.inference_mode(), amp_context:
            probabilities = handler.model(tensors)
        return [self._decode_results(row, blocked_tags) for row, blocked_tags in zip(probabilities, blocked_tag_sets)]

    async def classify(self, image: str, blocked_tags: list[str]) -> dict[str, Any]:
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._waiting.append((image, blocked_tags, future))
        if self._worker is None or self._worker.done():
            self._worker = asyncio.create_task(self._drain_batches())
        return await future

    async def _drain_batches(self) -> None:
        # A short window lets independently fetched thumbnail requests arrive
        # together; after that batches run continuously until the queue drains.
        await asyncio.sleep(0.025)
        while self._waiting:
            batch = self._waiting[: self.batch_size]
            del self._waiting[: self.batch_size]
            try:
                results = await asyncio.to_thread(self._classify_batch_sync, [image for image, _, _ in batch], [blocked_tags for _, blocked_tags, _ in batch])
                for (_, _, future), result in zip(batch, results):
                    if not future.done(): future.set_result(result)
            except Exception as exc:
                for _, _, future in batch:
                    if not future.done(): future.set_exception(exc)


tagger = Tagger()


@asynccontextmanager
async def lifespan(_: FastAPI):
    tagger.load()
    yield


app = FastAPI(title="Pixiv Cleaner AI", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["POST", "GET"],
    allow_headers=["Content-Type"],
)


@app.get("/", response_class=HTMLResponse)
def webui() -> str:
    return """<!doctype html>
<html><head><meta charset=\"utf-8\"><title>Pixiv Cleaner AI</title>
<style>body{max-width:760px;margin:40px auto;background:#171717;color:#eee;font:16px system-ui}button,input{font:inherit;margin:8px 0}pre{white-space:pre-wrap;background:#252525;padding:16px;border-radius:8px}img{max-width:320px;max-height:320px;display:block;margin:12px 0}</style>
</head><body><h1>Pixiv Cleaner AI</h1><p>Локальная проверка через PixAI Tagger. Файл остаётся на этом компьютере.</p>
<input id=\"file\" type=\"file\" accept=\"image/*\"><img id=\"preview\" hidden><button id=\"run\" disabled>Анализировать</button><pre id=\"out\">Выберите изображение.</pre>
<script>
const file=document.querySelector('#file'), preview=document.querySelector('#preview'), run=document.querySelector('#run'), out=document.querySelector('#out');
let encoded='';
file.onchange=async()=>{const f=file.files[0];if(!f)return;encoded=(await new Promise((ok,bad)=>{const r=new FileReader;r.onload=()=>ok(r.result.split(',')[1]);r.onerror=bad;r.readAsDataURL(f)}));preview.src=URL.createObjectURL(f);preview.hidden=false;run.disabled=false;out.textContent='Готово к анализу.'};
run.onclick=async()=>{run.disabled=true;out.textContent='Анализ…';try{const r=await fetch('/classify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({image:encoded})});const data=await r.json();if(!r.ok)throw new Error(data.detail||r.status);out.textContent=JSON.stringify(data,null,2)}catch(e){out.textContent='Ошибка: '+e.message}finally{run.disabled=false}};
</script></body></html>"""


@app.get("/healthz")
def healthz() -> dict[str, Any]:
    return {
        "ready": tagger.handler is not None,
        "device": "cuda" if torch.cuda.is_available() else "cpu",
        "model_dir": str(MODEL_DIR),
    }


@app.get("/tags")
def tags() -> list[str]:
    if tagger.handler is None:
        raise HTTPException(status_code=503, detail="tagger is not loaded")
    return sorted(tagger.handler.index_to_tag_map.values())


@app.post("/classify")
async def classify(request: ClassifyRequest) -> dict[str, Any]:
    try:
        base64.b64decode(request.image, validate=True)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="image must be base64") from exc

    try:
        result = await tagger.classify(request.image, request.blocked_tags)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"tagger failed: {exc}") from exc

    return {"tags": result["feature"], "characters": result["character"], "ips": result["ip"]}
