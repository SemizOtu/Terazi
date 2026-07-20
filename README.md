# ⚖ TeraziPro — Terazi Veri Toplama ve Tartım Sistemi

Tarayıcıda çalışan, kurulum gerektirmeyen, eksiksiz bir terazi (tartı) veri toplama uygulaması.
Teraziden **Web Serial API** ile canlı veri okur; tartım kaydeder, tolerans kontrolü ve parça
sayımı yapar, ürün listelerini **Excel'den okur** ve kayıtları **Excel'e aktarır**.

> **Canlı uygulama:** https://semizotu.github.io/Terazi/

## Özellikler

- 🔌 **Teraziden canlı veri** — RS-232/USB seri port üzerinden (Web Serial API). Baud, veri biti,
  eşlik, dur biti, akış kontrolü ayarlanabilir. Sürekli yayın veya sorgulama (P, SI, S, Q… komutları) modu.
- 🧠 **Akıllı protokol ayrıştırıcı** — A&D, CAS, Mettler (SICS), Dini Argeo, Baykon, Desis, Tem gibi
  markaların yaygın çıktı biçimlerindeki sayıyı, birimi (kg/g/t/lb/oz) ve ST/US sabitlik bayraklarını
  otomatik tanır; gerekirse özel regex tanımlanabilir. Ham veri konsolu ile sorun giderme.
- ⚖ **Tartım modu** — ürün/lot/operatör bilgisiyle kayıt, elle kayıt, **otomatik kayıt**
  (ağırlık sabitlenince kendiliğinden), dara alma / dara silme / sıfırlama, klavye kısayolları.
- 🎯 **Kontrol modu (checkweigher)** — hedef + alt/üst tolerans; DÜŞÜK / UYGUN / YÜKSEK renkli
  gösterge, ibreli skala, sesli uyarı, uygun/uygunsuz sayaçları.
- 🔢 **Sayım modu** — birim ağırlıktan parça adedi; kefedeki N parçadan referans alma.
- 📦 **Ürün yönetimi** — ürün listesini **Excel'den (.xlsx/.xls/.csv) yükleme** (Türkçe/İngilizce
  başlıkları otomatik eşler), elle ekleme/düzenleme, Excel'e aktarma, örnek şablon.
- 🗂 **Kayıtlar** — tarih/ürün/lot filtresi, istatistikler (adet, toplam, ortalama, min, maks,
  standart sapma), eğilim grafiği, **Excel (.xlsx) ve CSV dışa aktarma** (özet sayfalı rapor).
- 🧪 **Simülasyon modu** — terazi olmadan tüm sistemi deneyin (sanal terazi gerçekçi veri üretir).
- 💾 **Veri güvenliği** — tüm veriler tarayıcıda (localStorage) saklanır, hiçbir sunucuya gönderilmez.
  JSON yedek alma / geri yükleme. PWA: ilk yüklemeden sonra çevrimdışı da çalışır.

## Kullanım

1. **https://semizotu.github.io/Terazi/** adresini masaüstü **Chrome** veya **Edge** ile açın
   (Web Serial API yalnızca bu tarayıcılarda ve HTTPS'te çalışır).
2. Teraziyi RS-232 → USB dönüştürücü ya da doğrudan USB ile bilgisayara bağlayın.
3. **Ayarlar** sekmesinden terazinin seri ayarlarını (baud vb.) kılavuza göre girin — çoğu terazi
   için varsayılan **9600, 8, Yok, 1** yeterlidir.
4. **Teraziye Bağlan** düğmesine tıklayıp listeden portu seçin.
5. Ağırlık gelmiyorsa: Ayarlar → *Veri modu: Sorgulama* yapıp `P` veya `SI` komutunu deneyin,
   *Ham veriyi göster* ile gelen veriyi izleyin.
6. Terazi yokken denemek için sağ üstteki **▶ Simülasyon** düğmesini kullanın.

### Excel ile çalışma

- **Ürünler → Excel'den Yükle**: `Kod, Ürün Adı, Hedef, Tol-, Tol+, Birim Ağırlık, Dara, Birim`
  başlıklı bir dosya yükleyin (örnek şablonu uygulamadan indirebilirsiniz). Başlıklar esnektir;
  İngilizce karşılıklar da tanınır, başlık yoksa sütun sırası A→H varsayılır.
- **Kayıtlar → Excel'e Aktar**: filtrelenmiş tartım kayıtlarını özet sayfası içeren bir
  `.xlsx` raporu olarak indirir.

## Geliştirme

Uygulama tamamen statiktir (HTML + CSS + vanilla JS, bağımlılık olarak yalnızca depoya gömülü
[SheetJS](https://sheetjs.com)). Yerelde çalıştırmak için:

```bash
python3 -m http.server 8000
# http://localhost:8000
```

Dağıtım, `.github/workflows/deploy.yml` iş akışıyla her push'ta GitHub Pages'e otomatik yapılır.

## Dosya yapısı

```
index.html              Uygulama arayüzü
css/app.css             Stiller
js/app.js               Seri port, protokol ayrıştırıcı, modlar, Excel, grafik
vendor/xlsx.full.min.js SheetJS (Excel okuma/yazma)
sw.js                   Service worker (çevrimdışı destek)
manifest.webmanifest    PWA bildirimi
ornek-urunler.xlsx      Ürün listesi örnek şablonu
```
