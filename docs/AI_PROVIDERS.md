# AI Providers, Sub-agents และหลายโปรเจกต์

DODO MCP สามารถเปิด runtime ของหลายโปรเจกต์ใน process เดียว และเรียกโมเดลจาก backend ผ่าน connection/profile ที่เจ้าของเลือกได้ โหมดส่วนตัวเป็นค่าเริ่มต้น เพิ่มโปรเจกต์, connection และ profile แล้วใช้งานได้ทันทีโดยไม่ต้องทำ allowlist ซ้ำ ส่วนเครื่องมือสร้างภาพจากแชตใช้ connection ได้โดยไม่ต้องสร้างโปรเจกต์หรือ profile

## เริ่มใช้งานผ่านเว็บ

1. เปิด `dodo start` หรือ `dodo --cli` แล้วเข้า Local Config จาก URL ส่วนตัวที่ terminal แสดง ใช้หน้าเว็บ loopback เท่านั้น หน้า "ภาพรวม" แสดงขั้นตอนถัดไป (เพิ่มโปรเจกต์ → เพิ่ม Provider → สร้าง Profile → เริ่มงาน) พร้อมสถานะและรายการที่ต้องตรวจสอบ
2. หน้า "โปรเจกต์": เพิ่ม absolute path ของ A/B แล้วพร้อมใช้ทันที การเลือกดู B ไม่เปลี่ยน default และไม่หยุด A
3. ใน **Providers & Profiles → AI Providers** เลือก preset หรือ Custom, protocol, Base URL และข้อมูลรับรอง เลือก Env ถาวรในเครื่องที่รัน DODO, เฉพาะรอบนี้ หรือ macOS Keychain ตามที่เซิร์ฟเวอร์รองรับ ฟอร์มใหม่เลือก Env ส่วน Ollama ที่ไม่ใช้คีย์เลือก Session ปุ่มบันทึกตรวจรูปแบบและ endpoint policy พร้อมแสดงเวลาที่บันทึก ปุ่มโหลดรายชื่อโมเดลตรวจคีย์ด้วยเมื่อ endpoint ส่งรายชื่อเอง สำหรับ Vertex AI ให้ใช้ปุ่มทดสอบการเชื่อมต่อ [ตั้งค่า Google Cloud Vertex AI](#google-cloud-vertex-ai)
4. หน้าเดียวกัน (ส่วน Agent Profiles): เลือกประเภท Coding/Review/Research, connection และ
   Model ID แล้วกด **สร้าง Agent** ได้เลย รายชื่อโมเดลที่โหลดจาก Provider จะปรากฏใน
   Agent form อัตโนมัติ ถ้า endpoint ไม่รองรับ model-list ให้พิมพ์ Model ID เอง ส่วน scopes,
   tool calling, image input, token budgets และราคาอยู่ใน **ตั้งค่าขั้นสูง**
5. หากเป็น installation ที่แชร์หลาย client ให้เปลี่ยน Settings เป็น managed แล้วกำหนด trust, project ACL, profile/client allowlist และ source egress ต่อโปรเจกต์ (การสลับโหมดมีกล่องยืนยันเสมอ) ในโหมดส่วนตัว ฟอร์มสิทธิ์รายโปรเจกต์ถูกซ่อนและแทนด้วยโน้ตสั้นพร้อม tooltip
6. ปุ่มทดสอบ inference/tool calling ส่งข้อมูลสังเคราะห์และอาจมีค่าใช้จ่าย ต้องยืนยันผ่านกล่อง warning ก่อนทุกครั้ง (ค่าใช้จ่ายที่ไม่ทราบแสดงว่า "ไม่ทราบ" ไม่ใช่ศูนย์) ระหว่างทดสอบมี loading modal และปุ่มถูกปิดกันส่งซ้ำ; ผลระบุชื่อ connection, Model ID, ชนิดการทดสอบ และเวลา ผลเก่าไม่รับรองค่าที่เปลี่ยนภายหลัง เมื่อพลาดจะแสดงทั้ง inline และ modal พร้อมข้อความว่าไม่ retry อัตโนมัติ โมเดลที่เปิด tool calling เองแต่ยังไม่ทดสอบยังไม่ถือว่า live coding integration ผ่าน
7. หน้า "Chat & Tasks": เลือกโปรเจกต์/profile ระบุงาน ส่งงานหนึ่งครั้ง (มี idempotency key กันงานซ้ำเมื่อ reconnect) แล้วดู "Runs & Jobs" แสดงสถานะอ่านง่าย ข้อความ, tool receipts และผล jobs อยู่ใน details ที่พับได้ การยกเลิก/ลบประวัติต้องยืนยันก่อน

ประวัติแสดงผลที่มองเห็นได้และหลักฐาน ไม่แสดง raw reasoning/continuation ของ provider หากติด approval ให้อ่านคำขอของ operation เป้าหมายและอนุมัติผ่าน owner controls จากนั้น Resume ด้วยผู้เรียกเดิม การกด Resume ไม่ขยาย scopes หรือ trust

## สร้างภาพและวิดีโอผ่าน Creative Media

ส่วน **Providers & Profiles → Creative Media** ใช้ connection/credential store เดียวกัน แต่เลือกโมเดลงานภาพและวิดีโอแยกจาก Agent Profile ไม่ต้องสร้าง profile เพื่อเรียกเครื่องมือสื่อ ฟอร์ม **เพิ่ม / แก้ไข Provider สำหรับสร้างภาพ** มี preset OpenAI, Google Gemini, Google Cloud Vertex AI และ Custom ค่าเริ่มต้น provider ยังเป็น OpenAI (`https://api.openai.com/v1`) ส่วนโมเดลของ config/preset ใหม่เป็น **Auto** บันทึก Custom ได้โดยไม่ต้องกรอก Model ID ก่อน และไม่เปลี่ยนโมเดลที่เคยบันทึกเอง วิดีโอมี `videoEnabled:false` และ `videoModel` ว่างจนเจ้าของตั้งค่าเอง

บันทึก provider ที่เปิดใช้แล้ว AI เรียกงานภาพจากแชตแบบ global ได้เลย ไม่ต้องสร้างหรือเลือกโปรเจกต์ ไม่ต้องเปิด media/image-upload switches หรือกำหนด project/client allowlist ฟิลด์เดิม `enabled`, `allowImageUpload`, `projectIds` ยังรับเพื่อความเข้ากันได้ แต่ไม่ใช้จำกัดงานภาพอีก โดย normalize เป็นการเลือก connection, `true`, `[]` ตามลำดับ สิทธิ์ global ใช้ได้กับ client ที่ยืนยันตัวตนระดับ installation และมี OAuth scopes ของ operation รวม managed mode โดยไม่ขอ project trust approval; legacy login ต้อง reconnect ส่วน delegated agent ที่ถูกจำกัดโปรเจกต์ใช้ global ไม่ได้ การส่ง context หรือ project target อย่างชัดเจนยังใช้ runtime/policy ของโปรเจกต์นั้น ส่วน `media_save` ต้องมี context ของโปรเจกต์ปลายทาง วิดีโอต้องเปิดเพิ่มสำหรับ connection/model ที่รองรับ ครอป PNG/แบ่ง grid ทำในเครื่องได้โดยไม่มีคีย์ การบันทึกตั้งค่าไม่เรียกโมเดลหรือทดสอบ inference คีย์แบบ Env ที่ DODO เก็บจะใช้ข้ามรีสตาร์ตได้ ส่วน Session ต้องใส่ใหม่

Creative Media ใช้ OpenAI-compatible Images API กับ connections แบบ Responses/Chat Completions, Gemini Interactions หรือ Gemini `generateContent`/`streamGenerateContent` บน Vertex AI ตาม protocol ที่เจ้าของเลือก หน้าเว็บแสดงรายการโมเดลอัตโนมัติเมื่อเปิด เปลี่ยน หรือบันทึก connection ผู้ใช้โหลดใหม่หรือกรอก Model ID เองได้ ชื่อโมเดลในรายการไม่รับรองว่าสิทธิ์ของคีย์ครอบคลุมการสร้างภาพ เครื่องมือ MCP รับ `model` รายคำขอในงานสื่อที่รองรับ โดยใช้ endpoint และข้อมูลรับรองของ connection ที่ตั้งไว้

Auto ให้ AI เรียก `creative_models` เพื่อดูรายชื่อจาก connection เดิม แล้วเลือกโมเดลตามงานและส่ง ID ใน `model` ของคำขอสร้างภาพ/แก้ภาพ/ลบพื้นหลัง/สร้างวิดีโอ ผู้ใช้ระบุ ID เองได้แม้ API ไม่รองรับ model-list และ explicit ID ไม่ถูกจำกัดด้วยรายชื่อสำรอง hardcoded ค่า `mediaHint` มาจากชื่อเท่านั้นและไม่รับรองความสามารถ ราคา หรือคุณภาพ ค่าตั้งเริ่มต้นไม่เปลี่ยนจากการเลือกแต่ละครั้ง

หาก client ไม่เลือกโมเดลหรือส่ง `auto` จะใช้ค่าเริ่มต้นที่บันทึกไว้ เมื่อ `imageModel` เป็น Auto DODO เลือกโมเดลภาพที่รู้จักจากรายการของ connection ผล `creative_job.model` เป็น ID ที่ใช้จริง และหากงานล้มเหลว DODO จะคงผลของคำขอเดิมเพื่อป้องกันการส่งงานเสียเงินซ้ำ การโหลดรายการใน UI หรือ `creative_models` ไม่สร้างภาพ

Gemini Interactions ใช้ `quality=auto`, ขอภาพ `1K` และแปลง size ที่เลือกเป็น aspect ratio โดย metadata แสดงขนาดภาพจริง คำขอ OpenAI-compatible ส่งตัวเลือกตาม Images API แต่ไม่รับรองว่าทุกบริการรองรับทุก quality/background การลบพื้นหลังยังต้องผ่านการตรวจ transparency จริง และ native Gemini ไม่ได้เปิด video compatibility ดู [Creative Media](CREATIVE_MEDIA.md), [OpenAI Images](https://developers.openai.com/api/docs/guides/image-generation) และ [Gemini Images](https://aistudio.google.com/docs/image-generation)

OpenAI ระบุว่า Sora 2 และ Videos API ยุติบริการเมื่อ 24 กันยายน 2026 และไม่มี API ทดแทนตรงตัว ระบบจึงปฏิเสธการเปิดวิดีโอกับ `api.openai.com` และไม่ตั้ง `sora-2` ให้อัตโนมัติ ดู [ประกาศยุติบริการ](https://developers.openai.com/api/docs/deprecations#2026-03-24-sora-2-video-generation-models-and-videos-api)

ผลภาพ/วิดีโอเป็น immutable resource ซึ่งใช้ `download_link_create` เพื่อแชร์ URL แบบ token บน HTTP origin ของ DODO ได้ เลือกอายุ 1, 2, 7, 14 หรือ 30 วัน และยกเลิกด้วย `download_link_revoke` ไม่ส่งไฟล์ให้ AI provider เพิ่มและไม่ใช้ API key ในลิงก์ ผู้ที่มี URL ดาวน์โหลดได้จนหมดอายุ/ถูกถอนสิทธิ์ จึงต้องเก็บ URL เป็นความลับ ส่วน `download_link_list` คืนเฉพาะ metadata ไม่มี token/URL ดู [คู่มือ download links](RESOURCES.md#temporary-token-download-links) ฟีเจอร์นี้แยกจาก connection/model settings และต้องมี HTTP server ที่ให้บริการไฟล์ได้

## Protocols

| Preset | Protocol | Base URL เริ่มต้น |
|---|---|---|
| OpenAI / GPT | Responses | `https://api.openai.com/v1` |
| Gemini | Native Interactions | `https://generativelanguage.googleapis.com/v1beta` |
| Google Cloud Vertex AI | Gemini GenerateContent | `https://aiplatform.googleapis.com/v1` สำหรับ Express และ `global` ส่วนภูมิภาคอื่น DODO เลือก URL ตาม Location |
| Claude | Anthropic Messages | `https://api.anthropic.com/v1` |
| MiniMax | Anthropic-compatible | `https://api.minimax.io/anthropic/v1` |
| GLM / Z.AI | Chat Completions | `https://api.z.ai/api/paas/v4` |
| Kimi | Chat Completions | `https://api.moonshot.ai/v1` |
| Ollama | Native Chat | `http://127.0.0.1:11434/api` |

Custom เลือก protocol และสร้างหลาย connection ของค่ายเดียวกันได้ รายชื่อและความสามารถขึ้นอยู่กับปลายทางและโมเดลที่บัญชีเข้าถึงได้ ผู้ใช้กรอก Model ID เองได้เมื่อไม่มีในรายการ Protocol Vertex AI ใช้ endpoint ทางการของ Google Cloud เท่านั้น

Adapter เก็บ call IDs และ continuation ของ protocol รวมถึง Anthropic thinking signatures, Gemini Interactions steps, Vertex AI thought signatures, Responses encrypted reasoning และ Chat/Ollama continuation แบบ private เพื่อส่งผล tools รอบถัดไปอย่างถูกต้อง Responses และ Gemini Interactions ใช้ `store:false` โดย Responses ขอ encrypted reasoning ด้วย การตั้งนี้ไม่เปลี่ยนนโยบาย retention ทั้งหมดของผู้ให้บริการ

เอกสาร protocol: [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling), [Gemini Interactions](https://ai.google.dev/gemini-api/docs/interactions-overview), [Anthropic tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview), [MiniMax compatibility](https://platform.minimax.io/docs/api-reference/text-anthropic-api), [GLM compatibility](https://docs.z.ai/guides/develop/openai/python), [Kimi API](https://platform.kimi.ai/docs/api/overview), [Ollama Chat](https://docs.ollama.com/api/chat)

Ollama loopback อาจเรียก cloud model ได้ ต้องเลือก inference location และใช้ปุ่มตรวจ metadata ไม่ติดป้ายว่า local จาก hostname เพียงอย่างเดียว การตรวจเป็นหลักฐานที่ endpoint รายงาน ไม่ใช่ OS network sandbox ดู [Ollama Cloud](https://docs.ollama.com/cloud)

## Credential และ endpoint

### Google Cloud Vertex AI

ใน **Local Config → Providers & Profiles** เลือก **Google Cloud Vertex AI** ในฟอร์ม **AI Providers** สำหรับ Agent หรือ **Creative Media → เพิ่ม / แก้ไข Provider สำหรับสร้างภาพ** สำหรับสร้างภาพจากแชต ทั้งสองฟอร์มใช้ connection ร่วมกันได้

#### เชื่อมต่อด้วย Service Account JSON

1. ในโปรเจกต์ Google Cloud ที่ระบุในไฟล์ เปิดใช้ Vertex AI API และให้ Service Account มีสิทธิ์เรียกโมเดล เช่น `aiplatform.endpoints.predict` ผ่านบทบาท `roles/aiplatform.user` หรือบทบาทที่กำหนดสิทธิ์ไว้ตามงาน [สิทธิ์ในการเรียกโมเดล](https://docs.cloud.google.com/gemini/platform/models/access-control)
2. เลือก **Service Account JSON** แล้วเลือกไฟล์คีย์ JSON ของ Google ขนาดไม่เกิน 32 KiB ผ่าน Local Config ของเจ้าของ เก็บไฟล์ต้นฉบับแยกจากไฟล์โปรเจกต์และข้อความในแชต DODO อ่าน **Project ID** จาก `project_id` ของไฟล์ โปรเจกต์ Google Cloud นี้ใช้กำหนดปลายทาง API ส่วนงานภาพใน DODO ใช้ได้จากแชตโดยไม่ต้องสร้างโปรเจกต์ DODO
3. ตรวจ **Location** ค่าเริ่มต้นคือ `global` สำหรับโมเดลที่มีให้ใช้ทั่วโลก หากต้องการเจาะจงภูมิภาค ให้ระบุภูมิภาคที่โมเดลรองรับ เช่น `us-central1` หรือเลือกหลายภูมิภาคด้วย `us` หรือ `eu` ตามสิทธิ์บริการ DODO ประกอบ URL ของ Google ให้เอง [ตารางโมเดลและภูมิภาค](https://docs.cloud.google.com/gemini/platform/resources/locations)
4. เลือก **Env ถาวรในเครื่องที่รัน DODO** เพื่อให้ใช้งานได้หลังรีสตาร์ต เลือก Session เพื่อเก็บเฉพาะรอบที่เปิดโปรแกรม หรือ macOS Keychain บน Mac แล้วบันทึก ใน Creative Media ใช้ปุ่ม **บันทึก Provider สำหรับภาพ** เพื่อเลือก connection นี้ทันที

DODO ใช้คีย์ในไฟล์ที่เลือกลงนามคำขอ OAuth 2.0 ด้วย RS256 และขอ access token อายุสั้นจาก Google ด้วย scope `https://www.googleapis.com/auth/cloud-platform` สิทธิ์จริงขึ้นอยู่กับ IAM ของ Service Account ระบบเก็บ token ในหน่วยความจำและขอใหม่เมื่อใกล้หมดอายุ การเชื่อมต่อนี้ใช้ข้อมูลจากไฟล์ที่อัปโหลดโดยตรง จึงไม่ต้องตั้ง Application Default Credentials (ADC) บนเครื่อง [การแลก JWT เป็น access token](https://developers.google.com/identity/protocols/oauth2/service-account)

Local Config แสดง Project ID, Location และสถานะข้อมูลรับรอง ส่วน DODO เก็บเฉพาะข้อมูลที่จำเป็นต่อการลงนามในที่เก็บที่เลือก การเก็บแบบ Env ใช้ไฟล์ส่วนตัวที่ควบคุมสิทธิ์โดยระบบปฏิบัติการ ผู้ที่อ่านไฟล์หรือสำเนาใน installation checkpoint ได้ สามารถแปลงข้อความ Base64url กลับเป็นคีย์ได้ ให้เก็บไฟล์นี้และข้อมูลสำรองไว้เป็นความลับ เมื่อหมุนคีย์ ให้แก้ connection เดิมแล้วอัปโหลดไฟล์ใหม่ หากแก้เฉพาะ Location ของบัญชีที่บันทึกไว้ให้เว้นช่องไฟล์ว่างได้ การเปลี่ยนวิธีเก็บข้อมูลหรือวิธียืนยันตัวตนต้องใส่ข้อมูลรับรองอีกครั้ง

#### เชื่อมต่อด้วย Express API Key

เลือก **Express API Key** ซึ่งเป็นค่าเริ่มต้น แล้วใส่คีย์จาก Google Cloud Console ใน **APIs & Services → Credentials** หรือกรอกชื่อตัวแปร Env ของเซิร์ฟเวอร์ที่เก็บคีย์ DODO ส่งคีย์ใน header `x-goog-api-key` ที่ endpoint ส่วนกลางโดยไม่ต้องระบุ Project ID หรือ Location [วิธีดูคีย์ของ Express mode](https://docs.cloud.google.com/gemini/platform/models/start/express-mode#api-keys)

#### ตรวจการเชื่อมต่อและเลือกโมเดล

กด **ทดสอบ Service Account ของ Vertex** หรือ **ทดสอบ API key ของ Vertex** ใน AI Providers หรือ **ทดสอบการเชื่อมต่อ (ไม่สร้างภาพ)** ใน Creative Media ระบบเรียก `countTokens` ด้วยข้อความทดสอบสั้น ๆ โดยใช้ `gemini-3.1-flash-image` ใน Express, `global`, `us`, `eu` หรือ `gemini-2.5-flash-image` ในภูมิภาคที่รองรับ ผลสำเร็จยืนยันว่าบัญชีเรียกวิธีนี้กับโมเดลนั้นได้ การสร้างภาพจริงขึ้นกับสิทธิ์ของบัญชี โควตาและภูมิภาค และอาจมีค่าใช้จ่าย

เมื่อใช้ **Service Account JSON** ระบบโหลดรายชื่อจาก [Vertex AI Model Garden](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1beta1/publishers.models/list) อัตโนมัติ (`source: "vertex"`) หาก Google ไม่ส่งโมเดลภาพที่ตรงกับ Location หรือไม่อนุญาตให้ดูรายการ (HTTP 403) ระบบใช้รายการสำรองของ DODO (`source: "catalog"`) หากโหลดหน้าถัดไปแล้วพบข้อผิดพลาด HTTP 4xx/5xx หลังได้โมเดลภาพบางส่วน ระบบคงรายการที่โหลดได้และแสดง `truncated: true` ยกเว้น HTTP 401 ซึ่งต้องตรวจข้อมูลรับรอง ส่วน **Express API Key** ใช้รายการใน DODO โดยตรง การโหลดรายชื่อและการทดสอบการเชื่อมต่อเป็นคนละขั้นตอน

**Creative Media** และ `creative_models` แสดงโมเดลภาพ ส่วน **AI Providers** และ **Agent Profiles** รวมโมเดลข้อความด้วย เลือก Model ID ที่เหมาะกับงาน Agent เอง สำหรับงานภาพเลือก **Auto** หรือกรอก ID แบบสั้นหรือแบบ `publishers/google/models/gemini-3.1-flash-image` ได้

หากต้องการใช้ **Nano Banana 3** ให้เลือก Service Account ที่ Location `global` แล้วตั้งโมเดลใน Creative Media เป็น Auto หรือ `gemini-nano-banana-3` เลือก **ความละเอียดภาพเริ่มต้น (Vertex AI)** แล้วกด **บันทึก Creative Media** ในแชตสามารถขอขนาดอื่นด้วย `imageSize` โดยไม่เปลี่ยนค่าเริ่มต้น หากต้องการ PNG พื้นโปร่งใสจาก `image_generate` หรือ `image_edit` ให้ใช้รุ่นนี้ที่ `1K` หรือ `2K` และส่ง `background: "transparent"` ดู [ตารางรุ่นและความละเอียด 1K–8K](CREATIVE_MEDIA.md#vertex-ai)

หากตรวจสิทธิ์ไม่ผ่าน ให้ตรวจคีย์และสิทธิ์ IAM เมื่อพบ HTTP 403 หรือเช็ก Model ID และ Location เมื่อพบ HTTP 404 ดู [รุ่นที่ให้บริการใน Express mode](https://docs.cloud.google.com/gemini/platform/models/start/express-mode#models)

### วิธีเก็บข้อมูลรับรอง

| วิธีเก็บ | ข้ามรีสตาร์ต | ที่เก็บ |
|---|---|---|
| Env ถาวรในเครื่องที่รัน DODO | ได้ เมื่อเก็บคีย์กับ DODO หรือ provision Env ภายนอกให้ process ทุกครั้ง | ไฟล์ Env ส่วนตัวใต้ `DODO_CONFIG_DIR/credentials/ai` หรือชื่อตัวแปรของเซิร์ฟเวอร์ที่เจ้าของระบุ |
| Session | ไม่ได้ | หน่วยความจำของ DODO process |
| macOS Keychain | ได้ | คลังคีย์ของ macOS บนเครื่องเซิร์ฟเวอร์ |

Env ใช้ได้บน Windows, Linux และ macOS โดยกรอก API Key ในฟอร์มและเลือก Env ระบบจะสร้างชื่อตัวแปรให้เองเมื่อเว้นชื่อว่าง เก็บคีย์แยกต่อ connection และอ่านกลับหลังเปิด DODO ใหม่ ไฟล์เก็บค่าเป็นข้อความ ไม่ใช่ OS vault; DODO จำกัดสิทธิ์ด้วย owner-only directory/file permissions บน POSIX (0700/0600) และ private ACL บน Windows ไฟล์อยู่นอกโปรเจกต์และไม่เขียน shell profile, Windows registry หรือ Env ทั้งเครื่อง ไม่ส่งค่าที่บันทึกไปเป็น environment ของ child jobs

ถ้ามี Env ที่ provision ไว้บนเครื่องเซิร์ฟเวอร์อยู่แล้ว ให้สร้าง connection แบบ Env ระบุ `credentialEnvVar` และเว้น API Key ว่าง DODO จะอ่าน inherited environment ของ process เมื่อยังไม่มีไฟล์ของ connection นั้น ชื่อต้องเป็น A–Z, 0–9 และ `_` จำนวน 3–128 ตัว เริ่มด้วยตัวอักษร และไม่ใช้ตัวแปร OS/loader สำคัญ เช่น `PATH` หรือ `NODE_OPTIONS` ตัวแปรที่ตั้งในเครื่องเบราว์เซอร์จะไม่มีผลต่อเซิร์ฟเวอร์อีกเครื่อง

ไฟล์ที่ DODO เก็บเองมีลำดับก่อนตัวแปรภายนอกเสมอ หากไฟล์มีปัญหา อ่านไม่ได้ หรือชื่อไม่ตรง จะหยุดและให้เจ้าของแก้ไขแทนการสลับไปอ่านแหล่งอื่น การเปลี่ยนค่า Env ภายนอกไม่เปลี่ยนคีย์ที่อนุญาตโดยอัตโนมัติ: กลับมาแก้ connection เดิม ยืนยัน endpoint/reference และบันทึกใหม่ก่อนเรียก API การกรอกคีย์ใหม่ใน UI จะเขียนไฟล์ส่วนตัวและเปลี่ยนไปใช้ค่าที่บันทึกนั้น การลบ connection ลบเฉพาะไฟล์ที่ DODO เป็นเจ้าของ ไม่ unset ตัวแปรภายนอก

ฟอร์มใหม่เลือก Env เมื่อเซิร์ฟเวอร์รองรับ ส่วน connection เดิมไม่เปลี่ยนวิธีเก็บ และ Provider API ยังคง `credentialStorage:'session'` เป็นค่าเริ่มต้นเมื่อไม่ได้ระบุ Keychain เปิดได้เฉพาะเซิร์ฟเวอร์ macOS แม้เปิดหน้าเว็บจากระบบอื่น และอาจมีหน้าต่างระบบให้เจ้าของอนุญาต

- State DB เก็บ credential reference/สถานะและ fingerprint สำหรับผูกคีย์กับ connection ส่วนไฟล์ Env เก็บค่าคีย์ ไม่ส่ง key กลับมาเติม UI ไม่มี key ใน repo, localStorage, URL, logs หรือ process arguments
- เปลี่ยน endpoint/protocol/storage/ชื่อตัวแปร Env ต้องกรอก key ใหม่ ไม่มีการส่ง key เดิมไปปลายทางใหม่ การแก้ connection ที่มี run ใช้อยู่ถูกปฏิเสธจนหยุด/จบงาน
- Public ใช้ HTTPS; loopback/LAN ต้องเลือกอนุญาต private endpoint ชัดเจน DNS ถูกตรวจทุก address แล้ว pin socket; ไม่ตาม redirect, metadata/link-local และ DODO MCP/admin ports ถูกปฏิเสธ
- การอนุญาต AI provider แยกจาก `allowWebFetch` และไม่เปิด Desktop/microphone/system audio หรือเปลี่ยน tunnel token ให้ persistent
- หน้าเว็บใช้ owner authentication เดิม; loopback ไม่ถือเป็น authentication ด้วยตัวเอง Public MCP ไม่มี admin routes

## MCP หลายโปรเจกต์

Full มีเครื่องมือรายตัว ส่วน Compact/Hybrid ใช้ gateways เดิม ตรวจ catalog/schema ของ build ที่รันด้วย `dodo_discover` ก่อนเรียก

```text
project_overview()
  → รายชื่อ projects ที่ caller ได้รับอนุญาต
project_overview(targetProjectId="prj_…")
  → workspaceId, workspaceEpoch และ ai.profiles ของเป้าหมาย

dodo_write(
  targetProjectId="prj_…",
  workspaceId="…", workspaceEpoch="…",
  operation="write_file",
  args={path:"example.txt", content:"alpha"}
)
```

`targetProjectId` เป็น optional สำหรับ Full tools และ Compact gateways ไม่ส่งหมายถึง default เดิม Scope/ACL/context ตรวจหลังเลือก target; OAuth identity ยังต้องมีอายุ, audience และ live grant ถูกต้อง Root-bound grants เดิมใช้ข้าม workspace ไม่ได้ `projectId/projectIds` ของ read federation เดิมยังเป็น read-only และห้ามผสมกับ target routing แบบกำกวม ห้ามใส่ target/context ซ้ำใน gateway args

## Sub-agent contract

Sub-agent ยังพร้อมใช้จากหน้า Local Config → Chat & Tasks เสมอ ส่วน MCP clients จะไม่
เห็น operations กลุ่มนี้โดยค่าเริ่มต้น เจ้าของเปิดได้ที่ **Settings → Sub-agent tools
ใน MCP** แล้ว restart DODO และ rescan/recreate MCP app เมื่อเปิด Full live catalog
จะเพิ่มสี่ tools ด้านล่าง ส่วน Compact/Hybrid ใช้ชื่อ gateways เดิม แต่ operation enum
และ `dodo_discover` จะมีสี่ operations นี้เฉพาะเมื่อเปิดเท่านั้น

```text
dodo_discover(operation="subagent_spawn")
dodo_assist_change(
  targetProjectId="prj_…", workspaceId="…", workspaceEpoch="…",
  operation="subagent_spawn",
  args={profileId:"profile_…",task:"แก้ฟังก์ชันและรัน test",idempotencyKey:"task-unique-0001"}
)
  → run ID

dodo_assist_read(operation="subagent_status", args={runId:"…"}, …context)
dodo_assist_read(operation="subagent_result", args={runId:"…",after:0}, …context)
dodo_assist_change(operation="subagent_control", args={runId:"…",action:"pause|resume|cancel"}, …context)
```

ตรวจชื่อ fields จาก `dodo_discover` ก่อนเรียก ผล result มี receipts แบบแบ่งหน้าและ `nextEventCursor` การ retry spawn ด้วย key/args เดิมได้ run เดิม key เดิมกับงานใหม่ถูกปฏิเสธ

Spawn ต้องมี `dodo:exec` และ profile ลดสิทธิ์จาก caller ได้เท่านั้น โหมดส่วนตัวถือว่าการลงทะเบียน project และการเลือก remote profile เป็น owner consent สำหรับ project access/source egress; โหมด managed ยังบังคับ project ACL และ profile/provider permission แยกกัน Child run ผูกหนึ่ง project ไม่เรียก agent ซ้อนหรือ owner controls และทุก model tool call ยังตรวจ original schema, live grant, epoch, expected hash, secret/path guards, sandbox และ output contract

ค่าเริ่มต้นพร้อมกัน 4 runs ทั้งเครื่อง, 2 ต่อ project, 1 ต่อ Ollama connection, queue 32; profile สูงสุด 20 model calls/50 tool actions/30 นาที ตั้ง input/output budget ตามโมเดล (เริ่ม 64,000/4,096) Input ใช้ UTF-8 byte bound แบบ conservative พร้อม image allowance ไม่ใช่ tokenizer ของทุกค่าย หากไม่มีข้อมูล usage/ราคา ค่าใช้จ่ายแสดง “ไม่ทราบ” ราคาที่กรอกเป็น estimate ไม่ใช่ billing guarantee

## Queue, pause และ recovery

Direct MCP, agent และ schedule ที่อาจแก้ไฟล์ใช้ mutation queue เดียวต่อโปรเจกต์ คำสั่ง shell/exec ถือคิวจน process จบ Read ยังขนานได้ คนละโปรเจกต์มี services/epoch/jobs แยกกันและไม่ใช้ `process.chdir()` คิวไม่ป้องกันโปรแกรมภายนอก จึงยังตรวจ expected hash ตอนถึงคิว และ workspace guard ไม่ใช่ OS sandbox

Pause หยุดขั้นถัดไป; job ที่เริ่มไปแล้วอาจทำต่อจนจบ Cancel พยายามหยุดเฉพาะ job ของ run นั้น ไม่ rollback ผลที่เกิดแล้วโดยอัตโนมัติ ทั้งสองอย่างไม่รับประกันยกเลิก provider billing สำหรับ request ที่ส่งไปแล้ว

History เก็บใน private SQLite แยก project/caller ไม่เป็น approved memory อัตโนมัติ ค้นหา/ลบ terminal runs และตั้ง retention ได้ Run events ส่งด้วย authenticated fetch + cursor; reconnect ไม่สร้างงานใหม่และไม่มี token ใน URL ปิด browser แล้วงานยังทำต่อเมื่อ DODO เปิดอยู่

หลัง DODO restart งานค้างเป็น `interrupted` ต้อง Resume ด้วยสิทธิ์ใหม่จาก caller เดิม หากผล inference/action ไม่แน่นอนจะบล็อก Resume และให้ตรวจ receipts ก่อนสร้างงานใหม่ ไม่ replay side effect เงียบ ๆ OAuth token ไม่ถูกเก็บเพื่อใช้ต่อถาวร delegation lease มีเพดาน 30 นาที; หมดอายุรอ authentication ใหม่ Revoke หยุดขั้นถัดไปโดยไม่ให้ owner Resume เป็นสิทธิ์ที่กว้างกว่า caller เดิม

## ข้อจำกัดและการตรวจรับ

- Runtime พร้อมใช้ได้ไม่เกิน 16 secondary projects ต่อ instance; ปิด runtime ที่ว่างก่อนเปิดเพิ่ม ถ้ามี requests/jobs/agents ใช้อยู่จะปฏิเสธการปิด/ถอด
- Chat รองรับข้อความและ explicit workspace image paths ผ่าน Resource Layer เมื่อ profile รองรับภาพ ไม่มีการอัปโหลดทั้ง repo หรือ binary อื่นไปโมเดลเอง
- Owner controls ที่ไม่ใช่งานประจำบางรายการใช้แบบฟอร์ม advanced operation/JSON ร่วม validation เดิม; เริ่มโปรแกรม/ปลด Keychain/macOS permissions ยังเป็นการกระทำของเจ้าของบนเครื่อง
- ตรวจผลทดสอบด้วยข้อมูลจำลองและผลการเรียก provider จริงใน [รายงานการทดสอบ](TEST_REPORT.md) และ manual checklist ของแต่ละแพลตฟอร์ม
- งานนี้ไม่เพิ่ม native Windows support, Git worktrees, training หรือ publish release อัตโนมัติ

## การตรวจการเชื่อมต่อและการบันทึกพร้อมกัน

Creative Media มีปุ่ม **ทดสอบการเชื่อมต่อ (ไม่สร้างภาพ)** ซึ่งตรวจข้อมูลรับรองผ่าน model metadata หรือ `countTokens` สำหรับ Vertex AI พร้อมเวลาและ latency รายการโมเดลที่โหลดจาก provider อ่านได้สูงสุด 10 หน้า/2,000 IDs/8 MiB และบอก `truncated` เมื่อข้อมูลยังไม่ครบ โดยไม่ตัด Model ID ให้กลายเป็นชื่อใหม่

`POST /api/ai/media` รองรับ partial update: field ที่ไม่ส่งคงเดิม ส่ง `connectionId:null` เพื่อล้าง selection และส่ง `expectedRevision` จาก state เพื่อป้องกันแท็บเก่าเขียนทับ หาก revision ไม่ตรงจะได้ 409 โดยไม่แก้ media state หน้าเว็บรายงานแยกเมื่อ provider บันทึกสำเร็จแล้วแต่การเลือกใช้กับงานสื่อล้ม คีย์ยังไม่ถูกล้างเมื่อ validation ในเครื่องไม่ผ่าน และล้างก่อนส่ง request จริง
