# YT Context Sub

Tiện ích Chrome Extension (Manifest V3) chạy trên **Cốc Cốc / Chrome**: dịch phụ đề YouTube sang **tiếng Việt theo ngữ cảnh** bằng **Gemini API** (Google AI Studio), tự động fallback sang **Google Translate** khi Gemini gặp sự cố, và có phương án dự phòng **nghe & dịch trực tiếp âm thanh tab** bằng Gemini khi video không có phụ đề.

> Extension **không tự chạy** khi bạn mới mở YouTube. Mọi hoạt động chỉ bắt đầu sau khi bạn bật trong popup.

---

## 1. Tính năng chính

### Nguồn phụ đề & dịch thuật
- **Ưu tiên caption có sẵn của YouTube** (không dùng API key Google, không tải video):
  - Chọn track thủ công trước (`kind !== 'asr'`), ưu tiên ngôn ngữ gốc của video, tránh chọn bản dịch tiếng Việt sẵn có làm nguồn; chỉ dùng ASR khi không có caption thủ công.
  - Lấy player response theo 3 tầng: đọc trực tiếp player trong MAIN world → `ytInitialPlayerResponse` → tải HTML trang watch.
  - Tải timedtext dạng `json3` (fallback XML/srv3), bỏ `tlang` để lấy bản gốc.
- **Hai chế độ dịch:**
  - **Nhanh:** batch 10 câu, cửa sổ nhìn trước 3 batch, 4 câu trước làm ngữ cảnh — ít token, phản hồi nhanh.
  - **Chất lượng cao:** Gemini phân tích metadata + 12 câu mẫu để tạo *context profile* (thể loại, nhân vật, quan hệ, xưng hô, thuật ngữ) một lần cho mỗi video, sau đó dịch batch 18 câu kèm profile + glossary + 6 câu trước làm ngữ cảnh.
- **Xưng hô tự suy luận theo ngữ cảnh**, gửi kèm các câu trước (gốc + bản dịch) làm previous context.
- **Tự học glossary:** Gemini đề xuất thuật ngữ/tên riêng/cách xưng hô sau mỗi batch (`learned_terms`), tự lưu theo kênh (đánh dấu “Tự học”). Bạn có thể sửa/xóa để biến thành mục của riêng mình.
- **Glossary & system prompt tùy chỉnh** lưu theo **Toàn cục** hoặc **theo từng kênh** (mục của kênh được ưu tiên hơn toàn cục), giới hạn 50 mục mỗi phạm vi. Sửa glossary/prompt/model/chế độ khi đang bật sẽ tự khởi động lại phiên dịch.
- **Fallback Google Translate** (không cần key) khi chưa có key, key sai, hết quota, lỗi mạng/timeout/5xx. Banner trong popup cho biết lý do fallback. Khi bạn đổi key hoặc quota hồi phục, extension tự thử lại Gemini (có cooldown trong bộ nhớ service worker để tránh spam request lỗi).
- **Retry:** lỗi mạng/5xx/timeout được thử lại với backoff (Gemini tối đa 2 lần trong lớp gọi API); lỗi batch ở content script được thử lại tối đa 2 lần (sau 2s rồi 5s).

### Dự phòng STT (nghe & dịch âm thanh tab bằng Gemini)
- Khi video **không có caption** hoặc tải caption thất bại, overlay hiện thẻ xác nhận **chi phí token**. Chỉ khi bạn bấm bắt đầu và chọn chia sẻ **“Tab này” + “Chia sẻ âm thanh tab”** thì extension mới ghi âm thanh tab.
- Ghi từng đoạn ~30 giây bằng `MediaRecorder`, chuyển sang **WAV PCM 16-bit mono 16 kHz** trong content script (Gemini không nhận `audio/webm`), gửi qua service worker tới Gemini để phiên âm và dịch sang tiếng Việt. Các đoạn được xếp hàng tuần tự (hàng đợi tối đa 4 đoạn) để không vượt quá tốc độ xử lý.
- Không có fallback Google Translate cho âm thanh. Không tải video, không thêm quyền `tabCapture`/`offscreen`.

### Overlay phụ đề
- Hiển thị đè lên video (không xuất SRT/VTT), hỗ trợ **song ngữ** (câu gốc ở trên, bản dịch ở dưới) hoặc **chỉ bản dịch**.
- Bật/tắt hiển thị, cỡ chữ (14–48 px), màu chữ, màu nền, độ mờ nền (0–95%), vị trí **Dưới / Trên / Tùy chỉnh**.
- Kéo nút **⋮⋮** trên overlay để di chuyển tự do trong player; vị trí được lưu lại (lưu ý: kéo sẽ chuyển vị trí sang “Tùy chỉnh”).
- **Offset ±5000 ms:** giá trị dương làm phụ đề hiện muộn hơn (trễ), giá trị âm làm phụ đề hiện sớm hơn.
- Tự tắt caption gốc của YouTube khi bật để tránh chồng chữ; có tùy chọn **“Giữ caption gốc của YouTube”**. Khi tắt extension hoặc đổi video, caption gốc được khôi phục nếu chính extension đã tắt nó.
- Đồng bộ `currentTime` tiết chế CPU: `timeupdate` + `requestVideoFrameCallback` (throttle ~100 ms), chỉ ghi DOM khi cue/nội dung/định dạng thay đổi.

### Vòng đời & tiết kiệm tài nguyên
- Chỉ hoạt động trên `*://*.youtube.com/*`.
- Bật/tắt thủ công trong popup; tùy chọn **“Tự động dịch khi chuyển video”** (mặc định tắt).
- Khi đổi video (SPA): **dừng mọi tác vụ, abort request, xóa trạng thái, ẩn overlay**; chờ URL ổn định **1,5 giây** rồi mới tự bật lại nếu bạn đã chọn auto-resume. Nếu URL đổi tiếp trong lúc chờ, timer được đặt lại; đổi đích danh sẽ hủy ý định auto.
- Chỉ dịch theo **cửa sổ quanh vị trí đang xem** (không dịch cả video dài ngay). Tạm dừng video thì không gửi batch mới; tab bị ẩn thì dừng vòng lặp vẽ và tạm hoãn gửi batch; seek xa thì hủy batch đang chờ/đang chạy nếu không còn hữu ích.
- Mỗi tab chỉ có tối đa 1 batch dịch đang chạy tại một thời điểm; service worker giới hạn **2 job nặng đồng thời**, hàng đợi FIFO, hỗ trợ hủy toàn bộ job theo tab.
- Cache bản dịch trong `chrome.storage.local` theo khóa `videoId + ngôn ngữ đích + mode + hash(glossary, prompt, model)`; **LRU tối đa 20 video** và tổng dung lượng ước tính ≤ 4 MB. Mục glossary tự học (`auto`) không ảnh hưởng khóa cache. Có thể xóa cache video hiện tại trong mục Nâng cao.

### Bảo mật & quyền riêng tư
- Gemini API key do bạn tự nhập, chỉ lưu trong `chrome.storage.local` trên máy (không đồng bộ cloud, không hardcode, không ghi log). Key chỉ được gửi tới `generativelanguage.googleapis.com`.
- Quyền khai báo: `storage`, `activeTab`, `scripting`; host permissions: `*://*.youtube.com/*`, `https://generativelanguage.googleapis.com/*`, `https://translate.googleapis.com/*`.

---

## 2. Cấu trúc dự án

```
yt-context-sub/
├── manifest.json               # Manifest V3
├── README.md
├── icons/
│   ├── icon16.png
│   ├── icon32.png
│   ├── icon48.png
│   └── icon128.png
├── popup/
│   ├── popup.html              # Giao diện điều khiển
│   ├── popup.css
│   └── popup.js                # ES module
├── content/
│   ├── transcript.js           # Đọc player/caption, parse json3/XML/srv3, tìm cue (classic script)
│   ├── content.js              # Lifecycle, overlay, scheduler, STT, kéo thả (classic script)
│   └── overlay.css             # Style overlay & thẻ xác nhận STT
├── background/
│   └── service-worker.js       # Hàng đợi job, dịch, cache, glossary, STT, cooldown
└── lib/
    ├── utils.js                # Hằng số, settings mặc định, retry, JSON parser, tiện ích
    ├── gemini.js               # Gọi Gemini API (dịch batch, profile, transcribe audio)
    ├── gtranslate.js           # Fallback Google Translate (gộp câu, tự dịch từng câu nếu lệch dòng)
    ├── cache.js                # Cache LRU trong chrome.storage.local
    └── glossary.js             # Glossary hiệu lực, prompt theo phạm vi, tự học glossary
```

---

## 3. Cài đặt

### Yêu cầu
- Cốc Cốc (bản Chromium mới, khuyến nghị ≥ 110) hoặc Google Chrome ≥ 110.
- Kết nối Internet để gọi Gemini / Google Translate / YouTube.

### Các bước cài đặt (Load unpacked)
1. Tải/mở thư mục dự án `yt-context-sub` trên máy.
2. Mở địa chỉ quản lý tiện ích:
   - **Cốc Cốc:** nhập `coccoc://extensions` trên thanh địa chỉ (hoặc `chrome://extensions`).
   - **Chrome:** nhập `chrome://extensions`.
3. Bật **Chế độ dành cho nhà phát triển (Developer mode)** ở góc trên bên phải.
4. Bấm **Tải tiện ích đã giải nén / Load unpacked** và chọn thư mục `yt-context-sub` (thư mục chứa `manifest.json`).
5. Ghim biểu tượng **YT Context Sub** lên thanh công cụ để mở popup nhanh.
6. Mở hoặc **tải lại (F5)** một trang `https://www.youtube.com/watch?v=...` để content script được nạp.

> Sau khi sửa mã nguồn: vào trang quản lý tiện ích bấm **Reload** (biểu tượng xoay) trên thẻ extension, sau đó tải lại trang YouTube (F5) vì content script cũ vẫn nằm trên tab đang mở.

### Lấy Gemini API key (miễn phí)
1. Truy cập **Google AI Studio**: <https://aistudio.google.com/app/apikey>.
2. Đăng nhập tài khoản Google → bấm **Create API key** → chọn/tạo project.
3. Sao chép key (dạng `AIza...`). Key gắn với project đang chọn trong AI Studio; khi tạo key ở AI Studio, API **Generative Language** của project đó được bật sẵn.
4. Mở popup YT Context Sub → dán vào ô **Gemini API key** → bấm **Lưu key**.
   - Nút **Hiện/Ẩn** chỉ đổi cách hiển thị key trong popup.
   - Không có key vẫn dùng được ở mức cơ bản nhờ Google Translate (không áp dụng cho STT).
   - Model mặc định là `gemini-3.5-flash-lite` (dòng model mới được Google khuyến nghị); có thể đổi ở **Nâng cao → Model Gemini**. Các tên cũ như `gemini-2.5-flash` đã ngừng hỗ trợ với project mới và được tự chuyển về model mặc định.

---

## 4. Hướng dẫn sử dụng

1. Mở một video trên YouTube (dạng `watch?v=...`, `shorts`, `live`, `embed` trên youtube.com).
2. Bấm biểu tượng extension để mở popup. Popup hiển thị tiêu đề video, kênh và trạng thái hiện tại.
3. (Lần đầu) nhập Gemini API key và bấm **Lưu key**.
4. Chọn **Chế độ dịch**:
   - **Nhanh** — mặc định, tiết kiệm token.
   - **Chất lượng cao** — phân tích bối cảnh trước, tốn token hơn; phù hợp video dài, nhiều nhân vật, nội dung chuyên ngành.
5. Bật **công tắc “Bật dịch trên tab này”** hoặc bấm **“Dịch video này”**.
   - Tiến độ hiển thị dạng `đã dịch/tổng số câu` trong popup.
   - Khi phụ đề xuất hiện, overlay hiện trên video; kéo **⋮⋮** để di chuyển.
6. Khi đang bật, bạn có thể bấm **“Khởi động lại video này”** để dừng và bắt đầu lại từ đầu (giữ cache).
7. Tắt công tắc để dừng ngay: mọi request đang chạy bị hủy, overlay ẩn, caption gốc được khôi phục.

### Tùy chọn đáng chú ý trong popup
| Nhóm | Tùy chọn | Ghi chú |
| --- | --- | --- |
| Trạng thái | **Tự động dịch khi chuyển video** | Chỉ áp dụng khi tab đã bật dịch trước đó; chờ URL ổn định 1,5 giây. |
| Hiển thị phụ đề | Hiện phụ đề trên video | Tắt để ẩn overlay (vẫn có thể tiếp tục dịch ngầm). |
| | Cỡ chữ, màu chữ, màu nền, độ mờ nền | Áp dụng ngay, không cần tải lại. |
| | Vị trí | Dưới / Trên / Tùy chỉnh (chỉ chọn được sau khi đã kéo overlay). |
| | Offset (ms) | Dương = hiện muộn hơn, âm = hiện sớm hơn; trong khoảng −5000…5000. |
| | Song ngữ | Bật: câu gốc + bản dịch; tắt: chỉ bản dịch. |
| | Giữ caption gốc của YouTube | Mặc định extension tự tắt caption gốc để tránh chồng chữ. |
| Glossary & phong cách dịch | Phạm vi | **Kênh hiện tại** hoặc **Toàn cục**; lưu riêng từng phạm vi. |
| | System prompt tùy chỉnh | Để trống dùng câu lệnh mặc định; nút **Dùng mặc định** xóa prompt tùy chỉnh. |
| | Glossary | Mỗi dòng gồm Nguồn → Bản dịch, loại (Thuật ngữ / Tên riêng / Xưng hô). Mục “Tự học” do Gemini đề xuất; sửa/xóa để thành mục của bạn. |
| | Lưu glossary & prompt | Nếu video đang dịch, phiên dịch tự khởi động lại để áp dụng ngay. |
| Nâng cao | Model Gemini | Mặc định `gemini-3.5-flash-lite`; để trống khi lưu cũng quay về mặc định. Tên model cũ (`gemini-2.5-flash`, `gemini-2.0-flash`, `gemini-1.5-flash`…) tự chuyển về model mặc định. Đổi model làm mới cooldown và khởi động lại phiên đang chạy. |
| | Xóa cache video này | Xóa bản dịch đã cache của video hiện tại; nếu đang bật sẽ dịch lại từ đầu. |

### Khi video không có phụ đề (STT fallback)
- Overlay sẽ hiện thông báo kèm cảnh báo **tốn token Gemini**. Bấm **“Bắt đầu nghe & dịch (Gemini)”**.
- Trình duyệt hiện hộp thoại chia sẻ: chọn **“Tab này”** và bật **“Chia sẻ âm thanh tab”** (nếu không thấy âm thanh, tùy phiên bản trình duyệt có thể cần chọn “Toàn bộ màn hình” + bật âm thanh).
- Mỗi ~30 giây một đoạn được gửi đi; phụ đề xuất hiện dần và có thể lệch thời gian — dùng **Offset** để chỉnh nếu cần.
- Bấm nút dừng chia sẻ của trình duyệt hoặc tắt công tắc để dừng. Nếu chưa có API key, extension báo lỗi và không ghi âm.

---

## 5. Cách hoạt động (tóm tắt kỹ thuật)

1. **Popup** đọc/ghi cài đặt tuần tự (đọc mới rồi ghi để không đè dữ liệu background vừa học) trong `chrome.storage.local`, gửi lệnh tới content script của tab hiện tại (`YTCS_GET_STATE`, `YTCS_SET_ENABLED`, `YTCS_START`, `YTCS_RESTART`) và nhận trạng thái đẩy về (`YTCS_STATE_PUSH`).
2. **Content script** lấy metadata video, nhờ background đọc player response (MAIN world), tải caption (background có host permission, fallback fetch trực tiếp cùng origin), hiển thị overlay, rồi gửi từng batch câu chưa dịch tới background theo cửa sổ quanh vị trí phát.
3. **Service worker** xếp hàng job (tối đa 2 chạy đồng thời), đọc cài đặt mới nhất, kiểm tra cache, gọi Gemini (kèm previous context, glossary, profile nếu ở chế độ Chất lượng cao, prompt tùy chỉnh), học glossary, ghi cache; nếu Gemini lỗi thì fallback Google Translate.
4. **Scheduler trong content:** nếu cửa sổ gần (từ vị trí hiện tại đến hết batch kế tiếp) còn câu thiếu thì bắt đầu batch từ câu thiếu đầu tiên; nếu đã đủ thì chỉ prefetch xa hơn khi tích được ít nhất nửa batch câu mới. Lỗi batch được thử lại 2 lần; hết lượt mới báo lỗi và tự thử lại khi vị trí phát tiến gần batch lỗi.
5. **Fallback & cooldown:** lỗi Gemini được phân loại (`quota`, `auth`, `model`, `network`, khác) và đặt cooldown trong bộ nhớ service worker (quota ~15s, auth ~3–5 phút, model ~5 phút, network ~10s; tôn trọng `Retry-After` nếu có). Batch đó vẫn được dịch bằng Google Translate để không gián đoạn trải nghiệm. Khi bạn đổi API key hoặc model, cooldown được xóa để thử Gemini ngay. Lỗi `model` (`MODEL_NOT_FOUND`/404) hiện rõ trên banner popup kèm gợi ý sửa trong Nâng cao; request body gửi Gemini được tối giản tham số với dòng Gemini 3 trở lên (không gửi `temperature`/`thinkingBudget`) để tránh lỗi 400 do khác biệt `generationConfig`.

### Hợp đồng message giữa content và background
| Message | Mục đích |
| --- | --- |
| `YTCS_GET_PLAYER` | Lấy metadata + danh sách caption track của video. |
| `YTCS_FETCH_TIMEDTEXT` | Tải nội dung timedtext (tự đặt `fmt=json3`). |
| `YTCS_TRANSLATE_BATCH` | Dịch một batch câu (có cache + fallback). |
| `YTCS_LOAD_CACHE` | Nạp trước bản dịch đã cache của video theo cấu hình hiện tại. |
| `YTCS_CANCEL_TAB` | Hủy mọi job đang chờ/đang chạy của tab. |
| `YTCS_TRANSCRIBE_AUDIO` | Phiên âm + dịch một đoạn audio bằng Gemini. |
| `YTCS_CLEAR_VIDEO_CACHE` | Xóa cache mọi cấu hình của một video. |
| `YTCS_STATE_PUSH` | Content đẩy trạng thái mới nhất cho popup. |
| `YTCS_PING` | Kiểm tra service worker hoạt động. |

---

## 6. Giới hạn đã biết & lưu ý

- **Chưa được kiểm thử thực tế trên trình duyệt/YouTube** trong môi trường phát triển (không có trình duyệt và trang YouTube thật). Đã kiểm tra tĩnh: cú pháp toàn bộ JS (`node --check`), JSON manifest, đối chiếu id HTML với popup JS, và unit test cho các hàm thuần (chuẩn hóa cài đặt, chuẩn hóa tên model cũ/mới, `generationConfig` theo dòng model, phân loại lỗi HTTP Gemini với fetch giả lập, glossary, cache key, parser JSON, parser caption json3, chọn track, fallback Google Translate với fetch giả lập). Hãy kiểm thử thủ công theo checklist ở mục 7.
- **STT cần chia sẻ âm thanh tab:** phụ thuộc hộp thoại chia sẻ của trình duyệt (một số phiên bản chỉ cho chia sẻ âm thanh khi chia sẻ toàn màn hình/tab). Chất lượng phụ thuộc tốc độ Gemini, có độ trễ ~30 giây/đoạn, tốn token đáng kể (đặc biệt video dài), không có fallback Google Translate và không có tính năng bỏ qua quảng cáo.
- **Google Translate không chính thức:** endpoint `translate.googleapis.com` miễn phí, không cần key, có thể bị giới hạn tần suất (HTTP 429) hoặc thay đổi. Trong môi trường phát triển, endpoint này trả về 429 nên định dạng gộp nhiều câu bằng `\n` chưa được xác minh thực tế; code có kiểm tra số dòng khớp và tự động dịch lại từng câu nếu lệch.
- **Gemini miễn phí có giới hạn quota** theo phút/ngày; khi hết quota extension tự chuyển sang Google Translate và tự thử lại Gemini sau cooldown (cooldown lưu trong bộ nhớ service worker nên có thể mất khi trình duyệt ngủ service worker).
- **Tên model Gemini thay đổi theo thời gian:** mặc định hiện tại là `gemini-3.5-flash-lite` (12/2026). Google có thể ngừng hoặc đổi tên model; khi đó có thể nhập tên model mới trong **Nâng cao → Model Gemini**. Extension gửi cấu hình tối thiểu (`maxOutputTokens`, `responseMimeType`) cho dòng Gemini 3 trở lên để hạn chế lỗi khi API thay đổi tham số.
- **YouTube có thể thay đổi cấu trúc:** việc đọc player response, tên nút caption (`.ytp-subtitles-button`), DOM tiêu đề/kênh đều dựa trên giao diện hiện tại và có thể hỏng nếu YouTube cập nhật lớn. Khi đó popup sẽ báo lỗi hoặc chuyển sang luồng STT.
- **Phạm vi trang:** chỉ `youtube.com` (bao gồm `www`, `m`, `music`… nếu có content script match). Không chạy trên `youtu.be`, trang nhúng ngoài youtube.com hay YouTube Kids.
- **API key lưu cục bộ dạng văn bản** trong `chrome.storage.local` (không mã hóa) — không dùng chung máy với người lạ hoặc dùng key có hạn mức quan trọng.
- **Cache** giới hạn 20 video gần nhất / ~4 MB nên có thể đẩy cache video cũ ra khi xem nhiều; xóa cache video chỉ ảnh hưởng video đó.
- **Không xuất file SRT/VTT**, không tải video; phụ đề chỉ hiển thị trên overlay.

---

## 7. Checklist kiểm thử thủ công gợi ý

1. **Cài đặt:** Load unpacked thành công, không lỗi trong `chrome://extensions`; service worker hiện trạng thái hoạt động.
2. **Chưa bật:** Mở video YouTube, chưa bấm gì → không có overlay, không có request tới Gemini/Google Translate trong tab Network của service worker.
3. **Popup trên tab không phải YouTube:** hiển thị “Chỉ hoạt động trên youtube.com”, công tắc bị vô hiệu.
4. **Gemini cơ bản:** Nhập key, chọn Nhanh, bật dịch trên một video có caption tiếng Anh → overlay hiện bản dịch tiếng Việt, tiến độ tăng dần, caption gốc YouTube tự tắt.
5. **Chế độ Chất lượng cao:** Đổi sang Chất lượng cao khi đang dịch → tự khởi động lại, batch lớn hơn; kiểm tra glossary có thêm mục “Tự học” nếu Gemini đề xuất.
6. **Fallback:** Xóa/sửa key sai → banner báo dùng Google Translate; nhập key đúng → khởi động lại, quay lại Gemini (banner fallback mất).
7. **Glossary & prompt:** Lưu một thuật ngữ ở phạm vi Toàn cục và một thuật ngữ khác ở phạm vi Kênh hiện tại → video dịch lại dùng đúng thuật ngữ; mục kênh ưu tiên hơn toàn cục.
8. **Overlay:** Thử cỡ chữ, màu, độ mờ, song ngữ/chỉ dịch, trên/dưới, offset dương/âm; kéo ⋮⋮ → vị trí được lưu, tùy chọn “Tùy chỉnh” được bật; tải lại trang vẫn giữ vị trí.
9. **Tắt/bật:** Tắt công tắc giữa lúc đang dịch → dừng ngay, overlay ẩn, caption gốc trở lại; bật lại → nạp cache và dịch tiếp, không gọi lại API cho câu đã dịch.
10. **Đổi video:** Bật tùy chọn auto-resume rồi chuyển video khác → trạng thái cũ bị xóa ngay, sau ~1,5 giây tự bật lại cho video mới; khi tắt auto-resume → đổi video thì dừng hẳn, phải bật lại thủ công.
11. **Seek / pause / ẩn tab:** Seek xa → hủy batch cũ nếu không còn cần (quan sát tab Network: request cũ bị abort); tạm dừng video → không gửi batch mới; ẩn tab → không có vòng lặp vẽ.
12. **Cache:** Xem cùng video với cùng cấu hình lần 2 → hiện bản dịch gần như tức thì không gọi API; bấm “Xóa cache video này” → dịch lại từ đầu.
13. **STT:** Chọn video không có phụ đề → thẻ cảnh báo chi phí token hiện trên overlay; bấm bắt đầu, chọn “Tab này” + chia sẻ âm thanh → sau ~30 giây phụ đề tiếng Việt xuất hiện; dừng chia sẻ → trạng thái “Âm thanh tab đã dừng”.
14. **Không có key:** Xóa key → video có caption vẫn dịch bằng Google Translate; STT báo cần key và không ghi âm.

---

## 8. Xử lý sự cố nhanh

| Hiện tượng | Cách xử lý |
| --- | --- |
| Popup báo “Extension chưa chạy trên tab này” | Tải lại trang YouTube (F5). Sau khi reload extension trong trang quản lý tiện ích, luôn tải lại tab YouTube trước khi mở popup. |
| Popup báo “Trang YouTube không phản hồi” | Tải lại trang (F5); nếu vẫn lỗi, kiểm tra tab có đúng là youtube.com và extension đang bật. |
| Luôn bị fallback Google Translate | Đọc banner lý do trong popup: `quota` (hết hạn mức), `auth` (key/ quyền truy cập bị từ chối — kiểm tra key đúng project đã bật Generative Language API), `model` (model không tồn tại/đã ngừng — xóa trống model trong Nâng cao rồi Lưu), `network` (kết nối tạm lỗi). |
| Không thấy overlay | Kiểm tra “Hiện phụ đề trên video”, video có caption chưa / trạng thái popup; thử cuộn tới thời điểm có câu phụ đề. |
| Phụ đề hiện lệch | Chỉnh Offset (ms) trong mục Hiển thị phụ đề. |
| Gemini báo lỗi 404 “không tìm thấy model” | Nguyên nhân thường gặp: model đã ngừng hỗ trợ với project mới (vd `gemini-2.5-flash` bị deprecated từ 01/12/2026), hoặc gõ sai tên model. Cách xử lý: mở **Nâng cao → Model Gemini**, xóa trống ô model rồi bấm **Lưu model** (extension tự dùng `gemini-3.5-flash-lite`); tên cũ cũng được tự chuyển về mặc định. Nếu vẫn 404, kiểm tra key thuộc đúng project đã bật Generative Language API và thử model khác đang được hỗ trợ. |
| Google Translate 429 | Chờ ít phút rồi thử lại, hoặc dùng Gemini key hợp lệ. |

---

## 9. Ghi chú phát triển

- Popup, background và `lib/*` dùng ES modules; `content/transcript.js` và `content/content.js` là classic script dùng chung namespace `globalThis.YTCS` (chạy trong isolated world). `transcript.js` phải được khai báo trước `content.js` trong `manifest.json`.
- Kiểm tra cú pháp nhanh (PowerShell/Node): sao chép từng file `.js` thành `.mjs` rồi chạy `node --check`.
- Service worker đăng ký `onInstalled` để tạo cài đặt mặc định trong `chrome.storage.local` khi cài lần đầu.
