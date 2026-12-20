(() => {
  const $ = (id) => document.getElementById(id);
  const iconFor = (description) => {
    const text = String(description || "").toLowerCase();
    if (/petir|thunder|badai/.test(text)) return "⛈️";
    if (/hujan lebat|heavy rain/.test(text)) return "🌧️";
    if (/hujan|rain/.test(text)) return "🌦️";
    if (/kabut|asap|mist|fog/.test(text)) return "🌫️";
    if (/cerah berawan|berawan tebal|mostly cloudy/.test(text)) return "🌥️";
    if (/cerah|clear|sunny/.test(text)) return "☀️";
    if (/berawan|cloud/.test(text)) return "☁️";
    return "🌤️";
  };
  const wibTime = (value) => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Update BMKG";
    return "Update " + new Intl.DateTimeFormat("id-ID", { hour:"2-digit", minute:"2-digit", timeZone:"Asia/Jakarta" }).format(date) + " WIB";
  };
  function forecastRows(data) {
    const rows = [];
    for (const group of data || []) {
      for (const items of (group.cuaca || [])) {
        if (Array.isArray(items)) rows.push(...items);
      }
    }
    return rows.filter(row => row && row.local_datetime && Number.isFinite(Number(row.t)));
  }
  async function loadWeather() {
    try {
      const response = await fetch("/api/weather/bmkg?adm4=33.07.09.1020", { headers:{ Accept:"application/json" } });
      const payload = await response.json();
      if (!response.ok || !Array.isArray(payload.data)) throw new Error(payload.error || "Data cuaca tidak tersedia");
      const rows = forecastRows(payload.data);
      if (!rows.length) throw new Error("Prakiraan BMKG kosong");
      const now = Date.now();
      const selected = rows.find(row => new Date(row.local_datetime).getTime() >= now) || rows[0];
      const selectedDate = selected.local_datetime.slice(0,10);
      const sameDay = rows.filter(row => row.local_datetime.slice(0,10) === selectedDate);
      const temperatures = sameDay.map(row => Number(row.t)).filter(Number.isFinite);
      const description = selected.weather_desc || "Cuaca diperbarui";
      $("weather-temperature").textContent = Math.round(Number(selected.t)) + "°";
      $("weather-range").textContent = "H:" + Math.max(...temperatures) + "° L:" + Math.min(...temperatures) + "°";
      $("weather-condition").textContent = description;
      $("weather-updated").textContent = wibTime(payload.fetchedAt || selected.local_datetime);
      $("weather-icon").textContent = iconFor(description);
      if (payload.stale || response.headers.get("X-Weather-Cache") === "STALE") $("weather-updated").textContent += " · cache terakhir";
    } catch (error) {
      $("weather-temperature").textContent = "--°";
      $("weather-range").textContent = "H:--° L:--°";
      $("weather-condition").textContent = "Cuaca tidak tersedia";
      $("weather-updated").textContent = "Data BMKG belum dapat dimuat";
      $("weather-icon").textContent = "☁";
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", loadWeather, { once:true });
  else loadWeather();
})();
