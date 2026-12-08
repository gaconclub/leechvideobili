# Ghi công mã nguồn mở / mô hình AI dùng trong iCast

iCast dùng các thư viện và mô hình dưới đây theo đúng giấy phép của chúng. Danh sách này đi kèm mọi bản phân phối.

| Thành phần | Dùng để | Giấy phép |
|---|---|---|
| [VieNeu-TTS](https://github.com/pnnbao97/VieNeu-TTS) (gói `vieneu`) + mô hình [VieNeu-TTS-v3-Turbo](https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo) | Giọng đọc tiếng Việt offline, nhân bản giọng | Apache-2.0 (mã + trọng số). Giọng nhân bản: chỉ dùng khi có sự đồng ý của chủ giọng. |
| [MOSS-Audio-Tokenizer-Nano](https://huggingface.co/OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX) (đi kèm VieNeu) | Bộ mã hoá âm thanh của VieNeu | Apache-2.0 |
| [parakeet-mlx](https://github.com/senstella/parakeet-mlx) | Chạy mô hình chép lời trên Mac chip Apple | Apache-2.0 |
| [onnx-asr](https://github.com/istupakov/onnx-asr) | Chạy mô hình chép lời trên Mac chip Intel (ONNX Runtime) | MIT |
| [Parakeet-CTC 0.6B Vietnamese](https://huggingface.co/nvidia/parakeet-ctc-0.6b-Vietnamese) (bản MLX: mlx-community/parakeet-ctc-0.6b-Vietnamese; bản ONNX cho Mac Intel: OpenVoiceOS/nvidia-parakeet-ctc-0.6b-vietnamese-onnx) | Chép lời tiếng Việt offline có mốc từng chữ | NVIDIA Open Model License — xem `backend/icast/assets/licenses/NVIDIA-Open-Model-License.txt` |
| [rembg](https://github.com/danielgatis/rembg) | Xoá nền ảnh nhân vật | MIT |
| [FreeCut](https://github.com/walterlow/freecut) (commit 5ceeeb3, đã Việt hoá + cầu nối với iCast) | Trình dựng video tự do kiểu CapCut | MIT. Giấy phép của 98 thư viện đi kèm: `backend/icast/assets/editor/THIRD_PARTY_NOTICES.txt` (bản build tự chặn thư viện GPL/AGPL) |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) (bản dựng chính thức b12359 cho Mac chip Apple / Mac chip Intel, chỉ tải khi người dùng bấm, kèm tệp LICENSE) | Chạy AI viết & nhìn ảnh trên máy (module tải thêm) | MIT |
| [Qwen3.5 9B](https://huggingface.co/Qwen/Qwen3.5-9B) / [4B](https://huggingface.co/Qwen/Qwen3.5-4B) của Alibaba Cloud (bản GGUF của [Unsloth](https://huggingface.co/unsloth/Qwen3.5-9B-GGUF)) | AI viết & nhìn ảnh trên máy (module tải thêm) | Apache-2.0 |
| [Depth Anything V2 Small](https://huggingface.co/depth-anything/Depth-Anything-V2-Small) (bản ONNX int8 của [onnx-community](https://huggingface.co/onnx-community/depth-anything-v2-small), tải khi dùng) | Chuyển động 3D chiều sâu cho ảnh tĩnh | Apache-2.0 (riêng bản Small; Base/Large KHÔNG dùng) |
| [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) (`face_detection_yunet_2023mar.onnx`, 232 KB, đi kèm trong `backend/icast/assets/models/`) | Tìm khuôn mặt để chia khung toàn / trung / cận cho MV ca sĩ AI | MIT — `backend/icast/assets/licenses/YuNet-MIT.txt` |
| Mô hình xoá nền BiRefNet-general-lite (tệp ONNX do rembg phát hành; Mac Intel chạy thẳng bằng ONNX Runtime) | Xoá nền ảnh nhân vật | MIT. KHÔNG dùng BRIA RMBG (phi thương mại) |
| [gradio_client](https://github.com/gradio-app/gradio) | Gọi các Space Hugging Face | Apache-2.0 |
| Phông chữ trong `backend/icast/assets/fonts/` | Phụ đề, ảnh bìa | SIL Open Font License 1.1 (tệp OFL-*.txt kèm theo) |
| [Nuitka](https://nuitka.net) | Biên dịch iCast thành mã máy (bản phát hành) | Apache-2.0 |

**Ghi công bắt buộc (NVIDIA Open Model License):** "Licensed by NVIDIA Corporation under the NVIDIA Open Model License."

Mô hình chạy qua dịch vụ ngoài (Hugging Face Spaces, fal.ai, Google Gemini) tuân theo điều khoản của dịch vụ đó và
không được phân phối kèm iCast.

Gói tuỳ chọn `piper` (piper-tts) theo GPL-3.0 — KHÔNG cài sẵn, không đóng gói kèm iCast; người dùng tự cài nếu muốn.
