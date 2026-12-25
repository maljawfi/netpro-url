# netpro-url

إضافة متصفح محلية بالكامل (Chrome / Brave / Firefox) لتتبع المضيفين والمنافذ التي تمت زيارتها وإظهار شارات مطابقة قبل النقر على نتائج البحث. التخزين 100% محلي عبر `IndexedDB` بدون أي اتصال شبكي خارجي أو telemetry.

## البناء والاختبار

```powershell
npm install
npm run typecheck
npm run lint
npm test
npm run build          # يبني dist/chromium و dist/firefox
```

المخرجات:

- `dist/chromium/` — Chrome/Brave (Manifest V3، `background.service_worker`, `incognito: "split"`).
- `dist/firefox/` — Firefox (Manifest V3، `background.scripts`, `incognito: "spanning"`).

## التحميل غير المحزوم مقابل حزم التوزيع

| الشكل | المسار | الاستخدام |
| --- | --- | --- |
| تحميل غير محزوم | `dist/chromium` / `dist/firefox` | التطوير والاختبار اليدوي عبر Load unpacked / Load Temporary Add-on |
| `.zip` | `releases/netpro-url-chromium.zip` | رفع Chrome Web Store أو توزيع مؤسسي/محلي لـ Chrome/Brave |
| `.xpi` | `releases/netpro-url-firefox.xpi` | التثبيت/التوقيع عبر `web-ext` أو AMO |
| `.crx` | `releases/netpro-url-chromium.crx` | تثبيت مؤسسي/محلي موقّع على Chrome/Brave |

كل حزم التوزيع تحتوي محتويات مجلد المتصفح من الجذر مباشرة (`manifest.json` في جذر الأرشيف، وليس داخل مجلد أب).

## أوامر التحزيم

```powershell
npm run package:zip    # يضغط dist/chromium إلى releases/netpro-url-chromium.zip
npm run package:xpi    # يضغط محتويات dist/firefox إلى releases/netpro-url-firefox.xpi
npm run package:crx    # ينشئ .crx موقعاً محلياً عند توفر CHROME_BIN/المسار الافتراضي و PRIVATE_KEY_PATH
npm run package:all    # build كامل ثم .zip و.xpi، ويضيف .crx تلقائياً إن كان PRIVATE_KEY_PATH مضبوطاً
```

- `package:zip` و`package:xpi` يتطلبان وجود `dist/...` مسبقاً (أو استخدم `package:all`).
- `package:crx` محلي فقط: يتطلب ثنائي Chrome/Brave (عبر `CHROME_BIN` أو مسار افتراضي مثل `C:\Program Files\Google\Chrome\Application\chrome.exe`) ومفتاحاً خاصاً `PRIVATE_KEY_PATH` يشير إلى ملف `.pem`. عند غياب أي منهما يفشل الأمر برسالة واضحة ولا يُنشئ أي `.crx` وهمي.
- `package:all` يتجاوز `.crx` برسالة واضحة عندما لا يكون `PRIVATE_KEY_PATH` مضبوطاً، ولا يخفق لذلك.

مثال (PowerShell):

```powershell
$env:CHROME_BIN = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$env:PRIVATE_KEY_PATH = "C:\keys\netpro-url.pem"
npm run package:crx
```

## ملاحظات التوقيع والتوزيع

- `.xpi` غير الموقّع من AMO قد يرفضه Firefox في النسخ الرسمية (Release/Beta)؛ استخدم `web-ext sign` أو AMO للتوقيع، أو استخدم Firefox Developer Edition/Nightly مع `xpinstall.signatures.required=false` للاختبار فقط.
- `.crx` الموقّع بمفتاح خاص محلي قد يتطلب سياسات مؤسسة/مطور (`ExtensionInstallForcelist` / `ExtensionInstallAllowlist` أو Developer Mode) للتثبيت على Chrome/Brave، ولا يصلح للنشر العام بدون حساب مطور.
- الاحتفاظ بالمفتاح الخاص `.pem` مسؤولية المستخدم: `.gitignore` يستثني `releases/` و`*.pem` و`*.crx`، ولا تضع أي مفتاح أو سر داخل المستودع. احتفظ بنسخة احتياطية آمنة من المفتاح لأن فقدانه يمنع إصدار تحديثات بنفس معرّف الإضافة.
- لا تحتوي هذه الإضافة أي اتصال شبكي خارجي عند التشغيل؛ أوامر التحزيم نفسها محلية بالكامل.

## التحميل اليدوي وتفعيل النوافذ الخاصة

- Chrome/Brave: `chrome://extensions` → Developer mode → Load unpacked → `dist/chromium` (أو اسحب/ثبّت الحزمة حسب سياستك). ثم Details → فعّل **Allow in Incognito** يدوياً.
- Firefox: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `dist/firefox/manifest.json`. ثم `about:addons` → الإضافة → Manage → **Run in Private Windows → Allow** يدوياً.
- لا يمكن للإضافة تجاوز إعدادات الخصوصية تلقائياً؛ التفعيل اليدوي شرط إلزامي.
- مع `incognito: "split"` في Chromium يعمل سياق التصفح الخفي بتخزين منفصل عن النوافذ العادية (سلوك متوقع). في Firefox مع `incognito: "spanning"` يكون التخزين مشتركاً بعد منح الإذن.

## البنية

- `src/shared/` — التطبيع، فحص الشبكات الخاصة، تخزين IndexedDB، الأنواع.
- `src/background/` — تسجيل `webNavigation.onCommitted` (`frameId === 0`, `http/https`)، رسائل `MATCH_HOSTS` المتوافقة عكسياً، ورسائل `MATCH_HOSTS_BATCH` (Batch Lookup: خريطة مطابقات مفهرسة بـ `hostname` أو `hostname#port`، حد أقصى 500 استعلام، إلغاء تكرار)، مع كاش LRU بسعة 1000 مدخل في `src/shared/lru.ts` يُحدَّث/يُبطل عند الكتابة والاستيراد والمسح وتعديل الإعدادات، ورسالة `INVALIDATE_CACHE` لمزامنة السياقات.
- `src/content/search-injector.ts` — جمع روابط وبطاقات نتائج البحث وحقن الشارات الآمنة مع `MutationObserver` مؤجّل ومراقبة أضيق لحاوية النتائج. المحركات المدعومة: Google، Bing، DuckDuckGo، Brave Search، Shodan (`shodan.io`)، ZoomEye (`zoomeye.ai`)، Censys (`search.censys.io`)، وFOFA (`fofa.info`) مع استخراج الروابط (`a[href]` و`[data-href]`) وبطاقات النص العادي `IPv4:Port` / `[IPv6]:Port` دون أي `innerHTML`، واستبعاد `mailto:`/`tel:`/`data:`/`blob:` مبكراً، وإرسال دفعة واحدة عبر Batch Lookup مع جدولة الدفعات المتبقية فوق 500 مضيف في دورات خمول لاحقة دون فقدان العناصر، وجدولة حقن البطاقات النصية عبر `requestIdleCallback` مع fallback إلى `setTimeout`. الشارات تحمل `dir="auto"` وتبايناً محسّناً للوضع الفاتح/الداكن وتلميحاً يشمل ملخص المنافذ وآخر زيارة.
- `src/popup/` — البحث الفوري، شريط تصفية سريع (الكل / منافذ متعددة / شبكات خاصة)، ملخص المنافذ المزارة، عداد الزيارات، تبديل `ignorePrivateNetworks`، تصدير/استيراد JSON بتحقق صارم، ومسح مع تأكيد صريح يعرض عدد المضيفين والزيارات، مع إرسال `INVALIDATE_CACHE` للخلفية بعد تغيير الإعدادات أو الاستيراد أو المسح.
- `manifests/` — `base` مشترك + طبقات `chromium` و`firefox`.
- `scripts/build.mjs` و`scripts/package.mjs` — البناء والتحزيم محلياً.
