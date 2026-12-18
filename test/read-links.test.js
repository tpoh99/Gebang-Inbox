import { SELF, env, createExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/worker.js";

const BASE = "https://inbox.test";
const PW = "password-awal-123";
const KEY = "k_test_0123456789abcdef0123456789"; // gitleaks:allow (kunci tes palsu)
let ipSeq = 1000;
const freshIp = () => `10.1.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

function req(path, { method = "GET", body, cookie, ip = freshIp(), headers = {} } = {}) {
  const h = { "CF-Connecting-IP": ip, ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (method !== "GET" && !("Origin" in h)) h.Origin = BASE;
  return SELF.fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function loggedIn() {
  const res = await req("/api/login", { method: "POST", body: { password: PW } });
  expect(res.status).toBe(200);
  return res.headers.get("Set-Cookie").split(";")[0];
}
async function addEmail(id, to, { subject = "Subjek", snippet = "", body = "", html = "", createdAt = new Date().toISOString() } = {}) {
  await env.DB.prepare(
    "INSERT INTO emails (id, from_addr, to_addr, subject, snippet, text_body, html_body, is_read, created_at) VALUES (?, 'pengirim@x.com', ?, ?, ?, ?, ?, 0, ?)"
  ).bind(id, to, subject, snippet, body, html, createdAt).run();
}
async function createLink(cookie, email) {
  const res = await req("/api/read-links", { method: "POST", body: { email }, cookie });
  expect(res.status).toBe(200);
  return res.json();
}
const keyOf = (link) => new URL(link).searchParams.get("key");
const read = (email, key, extra = "&format=json") =>
  req(`/read?email=${encodeURIComponent(email)}&key=${encodeURIComponent(key)}${extra}`);

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM emails"),
    env.DB.prepare("DELETE FROM settings"),
    env.DB.prepare("DELETE FROM ratelimit"),
    env.DB.prepare("DELETE FROM addresses"),
    env.DB.prepare("DELETE FROM read_links")
  ]);
});

describe("kelola link baca", () => {
  it("wajib sesi login: tanpa login 401, API key 403, tidak ada baris tersimpan", async () => {
    expect((await req("/api/read-links", { method: "POST", body: { email: "toko@example.com" } })).status).toBe(401);
    expect((await req("/api/read-links")).status).toBe(401);
    const apiKey = { Authorization: `Bearer ${KEY}` };
    expect((await req("/api/read-links", { method: "POST", body: { email: "toko@example.com" }, headers: apiKey })).status).toBe(403);
    expect((await req("/api/read-links", { headers: apiKey })).status).toBe(403);
    expect((await req("/api/read-links/abc", { method: "DELETE", headers: apiKey })).status).toBe(403);
    expect((await env.DB.prepare("SELECT COUNT(*) c FROM read_links").first()).c).toBe(0);
  });

  it("buat link: key acak 128-bit tampil sekali, di D1 hanya hash, daftar tanpa key/hash", async () => {
    const cookie = await loggedIn();
    const j = await createLink(cookie, "Toko@Example.com");
    expect(j.email).toBe("toko@example.com");
    expect(j.link.startsWith(`${BASE}/read?email=toko%40example.com&key=`)).toBe(true);
    const key = keyOf(j.link);
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(j.expires_at).toBe(null); // tanpa kedaluwarsa, cabut manual saja
    const row = await env.DB.prepare("SELECT * FROM read_links WHERE id = ?").bind(j.id).first();
    expect(row.expires_at).toBe(null);
    expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(key);
    const list = await (await req("/api/read-links", { cookie })).json();
    expect(list.links).toHaveLength(1);
    expect(list.links[0]).toMatchObject({ id: j.id, email: "toko@example.com", expires_at: null, revoked: false, last_used_at: null });
    expect(JSON.stringify(list)).not.toContain(key);
    expect(JSON.stringify(list)).not.toContain(row.key_hash);
    // Alamat otomatis terdaftar di allowlist supaya emailnya diterima.
    expect(await env.DB.prepare("SELECT addr FROM addresses WHERE addr = 'toko@example.com'").first()).toBeTruthy();
  });

  it("validasi alamat; parameter days diabaikan, tetap tanpa kedaluwarsa", async () => {
    const cookie = await loggedIn();
    for (const body of [
      { email: "toko@gmail.com" },
      { email: "ada spasi@example.com" },
      { email: "" },
      { email: 123 }
    ]) {
      expect((await req("/api/read-links", { method: "POST", body, cookie })).status).toBe(400);
    }
    const j = await createLink(cookie, "promo"); // nama saja diterima
    expect(j.email).toBe("promo@example.com");
    expect(j.expires_at).toBe(null);
    const withDays = await req("/api/read-links", { method: "POST", body: { email: "promo2@example.com", days: 1 }, cookie });
    expect(withDays.status).toBe(200);
    expect((await withDays.json()).expires_at).toBe(null);
  });

  it("mode allowlist aktif: alamat link baru tetap menerima email", async () => {
    const cookie = await loggedIn();
    await req("/api/allowlist/mode", { method: "POST", body: { only: true }, cookie });
    await createLink(cookie, "baru@example.com");
    const raw = "From: A <a@x.com>\r\nTo: baru@example.com\r\nSubject: Kode\r\nContent-Type: text/plain\r\n\r\nKode OTP kamu 112233";
    const bytes = new TextEncoder().encode(raw);
    let rejected = null;
    await worker.email(
      { from: "a@x.com", to: "baru@example.com", raw: new Response(bytes).body, rawSize: bytes.length, headers: new Headers(), setReject: (r) => { rejected = r; } },
      env,
      createExecutionContext()
    );
    expect(rejected).toBe(null);
    expect((await env.DB.prepare("SELECT COUNT(*) c FROM emails WHERE to_addr = 'baru@example.com'").first()).c).toBe(1);
  });
});

describe("GET /read", () => {
  it("key benar → email terakhir alamat itu saja + OTP, email alamat lain tidak bocor", async () => {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "toko@example.com");
    await addEmail("lain", "rahasia@example.com", { subject: "Punya orang", body: "Kode OTP 999999", createdAt: "2026-12-18T10:00:00.000Z" });
    await addEmail("lama", "toko@example.com", { subject: "Lama", body: "Kode OTP 111111", createdAt: "2026-12-18T08:00:00.000Z" });
    await addEmail("baru", "toko+netflix@example.com", {
      subject: "Verifikasi akun",
      snippet: "kode 731905",
      body: "Halo, sejak tahun 2026 kami berubah. Kode verifikasi kamu 731905, jangan dibagikan. Hubungi 0812 3456 7890.",
      createdAt: "2026-12-18T09:00:00.000Z"
    });
    const res = await read("toko@example.com", keyOf(link));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const j = await res.json();
    expect(j.email).toBe("toko@example.com");
    expect(j.otp).toBe("731905");
    expect(j.latest.subject).toBe("Verifikasi akun");
    expect(j.latest.from).toBe("pengirim@x.com");
    expect(j.latest.body).toContain("731905");
    expect(JSON.stringify(j)).not.toContain("999999");
    expect(JSON.stringify(j)).not.toContain("rahasia@example.com");
  });

  it("belum ada email → latest & otp null (JSON), format=text 404 kosong", async () => {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "kosong@example.com");
    const j = await (await read("kosong@example.com", keyOf(link))).json();
    expect(j).toEqual({ email: "kosong@example.com", otp: null, latest: null });
    const text = await read("kosong@example.com", keyOf(link), "&format=text");
    expect(text.status).toBe(404);
    expect(await text.text()).toBe("");
  });

  it("format=text → hanya kode OTP sebagai teks biasa", async () => {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "toko@example.com");
    await addEmail("e1", "toko@example.com", { subject: "OTP", body: "Your verification code is 482915." });
    const res = await read("toko@example.com", keyOf(link), "&format=text");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(await res.text()).toBe("482915");
  });

  it("email HTML-only (ala Meta): OTP + body dari html_body, script/style tidak bocor", async () => {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "meta@example.com");
    await addEmail("html1", "meta@example.com", {
      subject: "Your confirmation code for Meta Account email change",
      snippet: "",
      body: "",
      html:
        "<html><head><style>.code{letter-spacing:8px} /* 999999 */</style>" +
        '<script>var x = "888888 confirmation code";</script></head>' +
        "<body><div>Hi &amp; welcome,</div>" +
        "<p>Your confirmation code for Meta Account email change is:</p>" +
        '<div class="code" style="font-size:32px">4&nbsp;8&nbsp;2&nbsp;9&nbsp;1&nbsp;5</div>' +
        "<p>Ignore &#105;f this wasn&#x27;t you.</p></body></html>"
    });
    const j = await (await read("meta@example.com", keyOf(link))).json();
    expect(j.otp).toBe("482915");
    expect(j.latest.body).toContain("Your confirmation code");
    expect(j.latest.body).toContain("4 8 2 9 1 5");
    expect(j.latest.body).toContain("Hi & welcome");
    expect(j.latest.body).toContain("Ignore if this wasn't you.");
    expect(j.latest.body).not.toContain("999999");
    expect(j.latest.body).not.toContain("888888");
    expect(j.latest.body).not.toContain("<div");
    expect(j.latest.snippet).not.toBe("");
    const text = await read("meta@example.com", keyOf(link), "&format=text");
    expect(text.status).toBe(200);
    expect(await text.text()).toBe("482915");
  });

  it("text + HTML ada tapi kode hanya di HTML: OTP ketemu, body tetap teks biasa", async () => {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "campur@example.com");
    await addEmail("mix1", "campur@example.com", {
      subject: "Verifikasi",
      body: "Halo, buka versi HTML untuk melihat kodenya.",
      html: "<p>Kode verifikasi kamu <b>731905</b></p>"
    });
    const j = await (await read("campur@example.com", keyOf(link))).json();
    expect(j.otp).toBe("731905");
    expect(j.latest.body).toBe("Halo, buka versi HTML untuk melihat kodenya.");
  });

  it("key salah, alamat tak dikenal, dan domain lain → error generik yang sama", async () => {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "toko@example.com");
    const wrong = await read("toko@example.com", "0".repeat(32));
    const unknown = await read("tidakada@example.com", keyOf(link));
    const foreign = await read("toko@gmail.com", keyOf(link));
    for (const res of [wrong, unknown, foreign]) {
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Link tidak valid atau sudah dicabut." });
    }
  });

  it("link dicabut → ditolak; link lama tanpa kedaluwarsa tetap berlaku", async () => {
    const cookie = await loggedIn();
    const a = await createLink(cookie, "a@example.com");
    expect((await read("a@example.com", keyOf(a.link))).status).toBe(200);
    expect((await req(`/api/read-links/${a.id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await read("a@example.com", keyOf(a.link))).status).toBe(401);
    const list = await (await req("/api/read-links", { cookie })).json();
    expect(list.links.find((l) => l.id === a.id).revoked).toBe(true);

    const b = await createLink(cookie, "b@example.com");
    // Seolah dibuat bertahun-tahun lalu: tanpa kedaluwarsa, tetap bisa dipakai.
    await env.DB.prepare("UPDATE read_links SET created_at = ?, expires_at = NULL WHERE id = ?")
      .bind("2020-01-01T00:00:00.000Z", b.id).run();
    expect((await read("b@example.com", keyOf(b.link))).status).toBe(200);
    expect((await req("/api/read-links/tidak-ada", { method: "DELETE", cookie })).status).toBe(404);
  });

  it("5 kali key salah dari satu IP → 429, IP lain tetap bisa", async () => {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "toko@example.com");
    const ip = freshIp();
    for (let i = 0; i < 5; i++) {
      expect((await req(`/read?email=toko%40example.com&key=${"f".repeat(32)}`, { ip })).status).toBe(401);
    }
    expect((await req(`/read?email=toko%40example.com&key=${keyOf(link)}`, { ip })).status).toBe(429);
    expect((await read("toko@example.com", keyOf(link))).status).toBe(200);
  });
});

describe("GET /read halaman HTML (format bawaan)", () => {
  it("halaman OTP: alamat, kode besar, salin, refresh, polling 3 detik; isi email ter-escape", async () => {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "toko@example.com");
    await addEmail("xss1", "toko@example.com", {
      subject: '<script>alert("xss")</script> Kode verifikasi',
      body: 'Kode OTP kamu 482915. <img src=x onerror="alert(1)"> & "kutip"'
    });
    const res = await read("toko@example.com", keyOf(link), "");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'nonce-");
    const html = await res.text();
    expect(html).toContain("Kode Verifikasi OTP");
    expect(html).toContain("Inbox:");
    expect(html).toContain("toko@example.com");
    expect(html).toContain("4 8 2 9 1 5");
    expect(html).toContain("Ketuk kode untuk menyalin");
    expect(html).toContain("Refresh sekarang");
    expect(html).toContain("setInterval(poll, 3000)");
    expect(html).toContain('searchParams.set("format", "json")');
    // Payload email tidak boleh tampil mentah / bisa jalan.
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).not.toContain('<img src=x onerror=');
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img");
    // format=json dan format=text tetap seperti sebelumnya.
    const j = await (await read("toko@example.com", keyOf(link), "&format=json")).json();
    expect(j.otp).toBe("482915");
    expect(await (await read("toko@example.com", keyOf(link), "&format=text")).text()).toBe("482915");
  });

  it("belum ada kode: teks menunggu + placeholder strip; key salah → halaman error generik", async () => {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "kosong@example.com");
    const res = await read("kosong@example.com", keyOf(link), "");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Menunggu email OTP baru untuk kosong@example.com (update tiap 3 detik)...");
    expect(html).toContain("- - - - - -");
    expect(html).toContain("Refresh sekarang");

    const wrong = await read("kosong@example.com", "0".repeat(32), "");
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("Content-Type")).toContain("text/html");
    const wrongHtml = await wrong.text();
    expect(wrongHtml).toContain("Link tidak valid atau sudah dicabut.");
    expect(wrongHtml).not.toContain("kosong@example.com");
  });
});

describe("ekstraksi OTP", () => {
  async function otpFor(subject, body) {
    const cookie = await loggedIn();
    const { link } = await createLink(cookie, "otp@example.com");
    await addEmail("e" + Math.random(), "otp@example.com", { subject, body });
    const j = await (await read("otp@example.com", keyOf(link))).json();
    await env.DB.batch([env.DB.prepare("DELETE FROM emails"), env.DB.prepare("DELETE FROM read_links")]);
    return j.otp;
  }
  it("kode dekat kata kunci menang atas tahun, tanggal, dan nomor telepon", async () => {
    expect(await otpFor("Info 2026", "Per 18/12/2026 hubungi 0812 3456 7890. Kode OTP kamu: 654321.")).toBe("654321");
    expect(await otpFor("Kode verifikasi", "482915 adalah kode verifikasi kamu.")).toBe("482915");
    expect(await otpFor("PIN", "PIN kamu 7319, berlaku 5 menit.")).toBe("7319");
    expect(await otpFor("Verification", "Your verification code is 123 456.")).toBe("123456");
    expect(await otpFor("123456 adalah kode kamu", "Abaikan email ini kalau bukan kamu.")).toBe("123456");
  });
  it("tanpa kata kunci: 6 digit diambil, tahun saja tidak dianggap OTP", async () => {
    expect(await otpFor("Halo", "Angka keberuntunganmu 902104 hari ini.")).toBe("902104");
    expect(await otpFor("Selamat tahun baru", "Semoga 2027 lebih baik dari 2026.")).toBe(null);
  });
});

describe("panel UI", () => {
  it("halaman memuat panel Link baca per alamat", async () => {
    const html = await (await SELF.fetch(BASE + "/")).text();
    for (const id of ["linkTitle", "linkForm", "linkEmail", "linkUrl", "linkCopy", "linkList"]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("Link baca per alamat");
    expect(html).toContain("Buat link");
    expect(html).toContain("Cabut");
    expect(html).not.toContain('id="linkDays"');
    expect(html).toContain("berlaku sampai kamu cabut manual");
  });
});
