# netpro-url

إضافة متصفح محلية بالكامل (Chrome / Brave / Firefox) لتتبع المضيفين والمنافذ التي تمت زيارتها وإظهار شارات مطابقة قبل النقر على نتائج البحث. التخزين 100% محلي عبر `IndexedDB` دون أي اتصال شبكي خارجي أو telemetry.

## المعمارية المحلية

- جميع البيانات (سجلات الزيارات، الإعدادات، الفلاتر) تُحفظ في `IndexedDB` عبر `webextension-polyfill` ولا تُرسل إلى أي خادم خارجي.
- الفلترة للمضارب الخاصة (`127.0.0.1`، `10.0.0.0/8`، `172.16.0.0/12`، `192.168.0.0/16`) تكون قابلة للتخصيص عبر مبدِّل في الواجهة، وليس بشكل مكتوب في الكود.

## خطوط Cairo

- واجهة الاستخدام تعتمد خط Cairo (العربية + اللاتينية) المضمّن عبر `@font-face` في `src/popup/popup.css`، مع نسخ الخطوط (`fonts/cairo-arabic.woff2`، `fonts/cairo-latin.woff2`) إلى `dist/chromium/fonts` و `dist/firefox/fonts` أثناء البناء.

## أيقونات Google SVG التفاعلية

- حقن شارات SVG تفاعلية لروابط نتائج البحث في Google (أو بالمنشغلات المدعومة) عبر `src/content/search-injector.ts` باستخدام `createElementNS` فقط (لا `innerHTML`، ولا `insertAdjacentHTML`، ولا CDN).
- الشارات تدعم الضغط للتوسعة في تفاصيل المضيف (المنافذ، آخر زيارة، عدد الزيارات) وإغلاقها بزر Escape أو النقر خارج المنطقة.
- الأيقونات تتناسب مع الثيمين الفاتح والداكن (`color-scheme: light dark`).

## تحسينات RTL في الـ Popup

- شريط التصفية (الكل / منافذ متعددة / شبكات خاصة) يحتوي على أزرار `aria-pressed` وأيقونات SVG صغيرة مبنيتة عبر `createElementNS`.
- أزرار التصدير/الاستيراد (JSON / CSV / JSON) متساوية الارتفاع مع `white-space: nowrap` و `flex-shrink: 0`، مع فاصل بصري `.separator` مضبوط على نفس الارتفاع.
- حقول المضيف والمنافذ (`:3000`، `:443`) مصنّعة بـ `dir="ltr"` + `unicode-bidi: isolate` حتى لا تنقلب النقطتان.
- حقل البحث يحمل `unicode-bidi: plaintext` لحماية placeholder من التردد.
- شارة "محلي بالكامل" تتكيف مع الثيم الداكن/الفاتح عبر متغيرات الصوت.

## لقطات الشاشة

### نتائج Google مع شارات SVG تفاعلية

![نتائج بحث Google مع شارات SVG التفاعلية بجانب روابط النتائج](<Screenshots/Screenshot 2026-12-25 193128.png>)

صفحة نتائج Google (الوضع الداكن): تظهر شارات SVG خضراء تفاعلية بجانب روابط النتائج للإشارة إلى المضيفين الذين تمت زيارتهم، مع إمكانية الضغط لعرض التفاصيل.

### شارات الزيارة في نتائج البحث (إظهار المنافذ)

![صفحة نتائج البحث مع شارة "تمت الزيارة" والمنفذين :3002 و :8443](<Screenshots/Screenshot 2026-12-25 193352.png>)

صفحة نتائج بحث تُظهر شارة حالة الزيارة ("تمت الزيارة") مع رقم المنفذ بجانب روابط النتائج، مع الحفاظ على عزل الاتجاه RTL/LTR.

## البحث بالـ IP / المنفذ / الرابط

- يدعم البحث بكلمة مورا (IPv4 / IPv6) أو رقم المنفذ (مع أو بدون `:`) أو رابط كامل (`https://example.com/v1`).
- `filterRecords` في `src/popup/popup.ts` يرتب السجلات حسب آخر زيارة (أحدث أولاً) وينطبق الفلاتر السريعة (منافذ متعددة، شبكات خاصة).

## تصدير JSON / CSV واستيراد JSON

- `exportBackupJson` يُنتج ملف JSON قابلاً للتحميل (`triggerDownload`).
- `exportBackupCsv` يستخدم `escapeCsvCell` الذي يضيف تنصيصاً فردياً (`'`) لأي قيمة تبدأ بحروف خطيرة (`=`, `+`, `-`, `@`) ويفرم الفواصل واقتباسات.
- الاستيراد يتحقق صارماً (مخطط البيانات، الأنواع، الحدود) ولا يرمي استثناءات غير ملتقطة.
- حد أقصى لحجم ملف الاستيراد هو 5 ميغابايت.

## البناء

```powershell
npm install
npm run typecheck
npm run lint
npm test
npm run build          # يبني dist/chromium و dist/firefox
npm run package:zip    # ينشئ releases/netpro-url-chromium.zip
npm run package:xpi    # ينشئ releases/netpro-url-firefox.xpi
```

- كل حزمة تحتوي محتويات مجلد المتصفح من الجذر مباشرة (`manifest.json` في جذر الأرشيف).

## التحقق

- 175 اختبار وحدة (7 ملفات اختبار).
- `npm run typecheck` و `npm run lint` → بدون أخطاء.
- لا توجد ملفات `*.pem` داخل `dist/` أو `releases/`.
- لا توجد أي أوامر `innerHTML` أو `outerHTML` أو `insertAdjacentHTML` في ملفات المصدر TypeScript.

## التحميل اليدوي

- **Chrome/Brave**: `chrome://extensions` → Developer mode → Load unpacked → `dist/chromium`، ثم **Allow in Incognito** يدوياً.
- **Firefox**: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `dist/firefox/manifest.json`، ثم الإضافة → Manage → **Run in Private Windows → Allow** يدوياً.

## روابط التحميل

- `releases/netpro-url-chromium.zip` — Chrome/Brave (Manifest V3)
- `releases/netpro-url-firefox.xpi` — Firefox (Manifest V3)
