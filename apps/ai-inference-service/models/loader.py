import json
import logging
import os
from typing import Any, Dict, Optional, Tuple

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image

logger = logging.getLogger("ai-inference.model")

_IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


class FallbackProctorPredictor:
    """
    Predictor fallback berbasis metadata OpenCV jika file bobot CG-IWBP
    belum disalin ke models/exported_model/.
    """

    def predict(self, meta: Dict[str, Any]) -> Tuple[float, str, Dict[str, float]]:
        face_count = int(meta.get("face_count", 0))
        face_x = float(meta.get("face_x", 0.5))
        face_y = float(meta.get("face_y", 0.5))
        diff_mean = float(meta.get("diff_mean", 0.0))

        if face_count == 0:
            prob, label = 0.88, "NO_FACE"
        elif face_count > 1:
            prob, label = 0.94, "MULTIPLE_FACES"
        elif abs(face_x - 0.5) > 0.24 or abs(face_y - 0.5) > 0.26:
            prob, label = min(0.92, 0.62 + max(abs(face_x - 0.5), abs(face_y - 0.5))), "LOOKING_AWAY"
        elif diff_mean > 32.0:
            prob, label = min(0.85, 0.55 + (diff_mean - 32.0) / 80.0), "SUSPICIOUS_MOTION"
        else:
            prob, label = 0.08, "NORMAL"

        return float(prob), label, {"p_vis": float(prob), "p_aud": 0.0, "p_fus": float(prob)}


class NumPyMLPInference:
    """
    Inference-only MLP murni NumPy untuk memuat bobot .npz + StandardScaler .npz
    (tanpa ketergantungan scikit-learn, scipy, atau joblib).
    """

    def __init__(self, npz_path: str, scaler_npz_path: str):
        data = np.load(npz_path)
        self.n_layers = sum(1 for k in data.files if k.startswith("W"))
        self.W = [data[f"W{i}"].astype(np.float32) for i in range(self.n_layers)]
        self.b = [data[f"b{i}"].astype(np.float32) for i in range(self.n_layers)]

        scl = np.load(scaler_npz_path)
        self.mean = scl["mean"].astype(np.float32)
        self.scale = scl["scale"].astype(np.float32)
        self.scale = np.where(self.scale == 0.0, 1.0, self.scale)

    @staticmethod
    def _sigmoid(z: np.ndarray) -> np.ndarray:
        z = np.clip(z, -40.0, 40.0)
        return 1.0 / (1.0 + np.exp(-z))

    def predict_proba(self, x: np.ndarray) -> float:
        a = np.asarray(x, dtype=np.float32).reshape(1, -1)
        a = (a - self.mean) / self.scale
        for i in range(self.n_layers):
            z = a @ self.W[i] + self.b[i]
            a = np.maximum(0.0, z) if i < self.n_layers - 1 else self._sigmoid(z)
        return float(a.ravel()[0])


class MultimodalCGIWBPWrapper:
    """
    Loader utama untuk Best Model CG-IWBP (ONNX Runtime CPU, <500 MB deploy):
      - Visual : ResNet-34 ImageNet-1K ONNX FP16 (512-d) -> cg_iwbp_visual_mlp.npz
      - Audio  : Wavelet DWT db4 level 4 (2.5s, 45-d)    -> cg_iwbp_audio_mlp.npz
      - Fusion : Weighted Late Fusion (w_vis, w_aud, threshold) dari fusion_config.json
    Otomatis fallback ke FallbackProctorPredictor jika folder exported_model masih kosong.
    """

    def __init__(self, model_dir: str = "models/exported_model"):
        if not os.path.isabs(model_dir) and not os.path.exists(model_dir):
            service_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            candidate = os.path.join(service_root, model_dir)
            if os.path.exists(candidate):
                model_dir = candidate
        self.model_dir = model_dir
        self.backend = "fallback"
        self.fallback = FallbackProctorPredictor()

        self.ort_session: Optional[ort.InferenceSession] = None
        self.ort_input_name: Optional[str] = None
        self.vis_mlp: Optional[NumPyMLPInference] = None
        self.aud_mlp: Optional[NumPyMLPInference] = None
        self.w_vis = 0.85
        self.w_aud = 0.15
        self.threshold = 0.50

    def load(self) -> None:
        onnx_path = os.path.join(self.model_dir, "resnet34_512d.onnx")
        vis_npz = os.path.join(self.model_dir, "cg_iwbp_visual_mlp.npz")
        vis_scl = os.path.join(self.model_dir, "cg_iwbp_visual_scaler.npz")
        aud_npz = os.path.join(self.model_dir, "cg_iwbp_audio_mlp.npz")
        aud_scl = os.path.join(self.model_dir, "cg_iwbp_audio_scaler.npz")
        cfg_path = os.path.join(self.model_dir, "fusion_config.json")

        if not (os.path.exists(onnx_path) and os.path.exists(vis_npz) and os.path.exists(vis_scl)):
            logger.warning(
                "File model CG-IWBP/ONNX belum lengkap di '%s'. Menjalankan FallbackProctorPredictor.",
                self.model_dir,
            )
            self.backend = "fallback"
            return

        if os.path.exists(cfg_path):
            with open(cfg_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            self.w_vis = float(cfg.get("w_vis", 0.85))
            self.w_aud = float(cfg.get("w_aud", round(1.0 - self.w_vis, 4)))
            self.threshold = float(cfg.get("threshold", 0.50))

        sess_opts = ort.SessionOptions()
        sess_opts.intra_op_num_threads = max(1, min(4, os.cpu_count() or 2))
        sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        self.ort_session = ort.InferenceSession(
            onnx_path,
            sess_options=sess_opts,
            providers=["CPUExecutionProvider"],
        )
        self.ort_input_name = self.ort_session.get_inputs()[0].name
        self.vis_mlp = NumPyMLPInference(vis_npz, vis_scl)

        if os.path.exists(aud_npz) and os.path.exists(aud_scl):
            self.aud_mlp = NumPyMLPInference(aud_npz, aud_scl)
            self.backend = "cg_iwbp_multimodal_onnx"
        else:
            self.aud_mlp = None
            self.backend = "cg_iwbp_visual_only_onnx"

        logger.info(
            "Best Model CG-IWBP dimuat [%s] via ONNXRuntime CPU | W=(%.2f Vis, %.2f Aud) | thr=%.2f",
            self.backend,
            self.w_vis,
            self.w_aud,
            self.threshold,
        )

    @staticmethod
    def _preprocess_resnet34(frame_bgr: np.ndarray) -> np.ndarray:
        """Identik dengan ResNet34_Weights.IMAGENET1K_V1.transforms() (Resize 256 -> CenterCrop 224 -> Normalize)."""
        rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
        img = Image.fromarray(rgb)
        w, h = img.size
        if w < h:
            new_w, new_h = 256, int(round(h * 256 / w))
        else:
            new_h, new_w = 256, int(round(w * 256 / h))
        img = img.resize((new_w, new_h), Image.BILINEAR)
        left = (new_w - 224) // 2
        top = (new_h - 224) // 2
        img = img.crop((left, top, left + 224, top + 224))

        arr = np.asarray(img, dtype=np.float32) / 255.0
        arr = (arr - _IMAGENET_MEAN) / _IMAGENET_STD
        arr = np.transpose(arr, (2, 0, 1))
        return np.expand_dims(arr, axis=0).astype(np.float32)

    def _extract_visual_512d(self, frame_bgr: np.ndarray) -> np.ndarray:
        tensor = self._preprocess_resnet34(frame_bgr)
        feat = self.ort_session.run(None, {self.ort_input_name: tensor})[0].astype(np.float32)
        return np.nan_to_num(feat, nan=0.0, posinf=0.0, neginf=0.0).ravel()

    def predict(
        self,
        frame_bgr: np.ndarray,
        audio_dwt_45d: Optional[np.ndarray],
        meta: Dict[str, Any],
    ) -> Tuple[float, str, Dict[str, float]]:
        if self.backend == "fallback" or self.vis_mlp is None or self.ort_session is None:
            return self.fallback.predict(meta)

        vis_feat = self._extract_visual_512d(frame_bgr)
        p_vis = self.vis_mlp.predict_proba(vis_feat)

        if self.aud_mlp is not None and audio_dwt_45d is not None:
            p_aud = self.aud_mlp.predict_proba(audio_dwt_45d)
            p_fus = self.w_vis * p_vis + self.w_aud * p_aud
        else:
            p_aud = 0.0
            p_fus = p_vis

        if p_fus >= self.threshold:
            if meta.get("face_count", 1) == 0:
                label = "NO_FACE"
            elif meta.get("face_count", 1) > 1:
                label = "MULTIPLE_FACES"
            else:
                label = "AI_CHEATING_DETECTED"
        else:
            label = "NORMAL"

        return float(p_fus), label, {
            "p_vis": round(p_vis, 4),
            "p_aud": round(p_aud, 4),
            "p_fus": round(p_fus, 4),
        }
