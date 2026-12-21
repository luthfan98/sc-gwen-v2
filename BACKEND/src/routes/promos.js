import crypto from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createKasirPool, ensureKasirTargetsTable, getKasirTargets } from "../utils/kasir-targets.js";

export default async function promoRoutes(fastify) {
  const { sql, pool } = fastify.mssql;
  await ensureKasirTargetsTable({ pool, sql });
  try {
    await pool.request().query(`
      IF OBJECT_ID('dbo.GWEN_t_promosi_bundling', 'U') IS NOT NULL
      BEGIN
        IF COL_LENGTH('dbo.GWEN_t_promosi_bundling', 'is_batal') IS NULL
          ALTER TABLE dbo.GWEN_t_promosi_bundling ADD is_batal BIT NOT NULL CONSTRAINT DF_GWEN_t_promosi_bundling_is_batal DEFAULT 0;
        IF COL_LENGTH('dbo.GWEN_t_promosi_bundling', 'canceled_by') IS NULL
          ALTER TABLE dbo.GWEN_t_promosi_bundling ADD canceled_by VARCHAR(100) NULL;
        IF COL_LENGTH('dbo.GWEN_t_promosi_bundling', 'canceled_at') IS NULL
          ALTER TABLE dbo.GWEN_t_promosi_bundling ADD canceled_at DATETIME2 NULL;
        IF COL_LENGTH('dbo.GWEN_t_promosi_bundling', 'cancel_reason') IS NULL
          ALTER TABLE dbo.GWEN_t_promosi_bundling ADD cancel_reason VARCHAR(255) NULL;
      END
    `);
  } catch (err) {
    fastify.log.warn({ err }, "Skipping GWEN_t_promosi_bundling schema ensure");
  }
  const imageStorage = {
    endpoint: process.env.IMAGE_STORAGE_ENDPOINT || "https://img.gwencosmetic.com",
    publicUrl: (process.env.IMAGE_STORAGE_PUBLIC_URL || "https://img.gwencosmetic.com").replace(/\/+$/, ""),
    bucket: process.env.IMAGE_STORAGE_BUCKET || "promo-images",
    region: process.env.IMAGE_STORAGE_REGION || "us-east-1",
    accessKeyId: process.env.IMAGE_STORAGE_ACCESS_KEY,
    secretAccessKey: process.env.IMAGE_STORAGE_SECRET_KEY,
  };
  const mediaServiceUrl = (process.env.MEDIA_SERVICE_URL || imageStorage.endpoint || "https://img.gwencosmetic.com").replace(/\/+$/, "");
  const mediaServiceApiKey = process.env.MEDIA_SERVICE_API_KEY || "gwen_media_secret_api_key_2026";
  const imageS3 = imageStorage.accessKeyId && imageStorage.secretAccessKey
    ? new S3Client({
        endpoint: imageStorage.endpoint,
        region: imageStorage.region,
        forcePathStyle: true,
        credentials: {
          accessKeyId: imageStorage.accessKeyId,
          secretAccessKey: imageStorage.secretAccessKey,
        },
      })
    : null;
  const parseDate = (value) => {
    if (!value) return null;
    const dt = new Date(value);
    if (Number.isNaN(dt.getTime())) return null;
    return dt;
  };

  const parseTime = (value) => {
    if (!value) return null;
    const text = String(value).trim();
    if (!text) return null;
    return text.length === 5 ? `${text}:00` : text;
  };

  const formatTimeForDb = (value) => {
    if (!value) return null;
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value.toISOString().slice(11, 19);
    }
    const text = String(value).trim();
    if (!text) return null;
    if (/^\d{2}:\d{2}$/.test(text)) return `${text}:00`;
    if (/^\d{2}:\d{2}:\d{2}$/.test(text)) return text;
    const dt = new Date(text);
    if (!Number.isNaN(dt.getTime())) {
      return dt.toISOString().slice(11, 19);
    }
    return null;
  };

  const normalizeDateTimeForDb = (value) => {
    if (!value) return null;
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value;
    }
    const dt = new Date(value);
    if (!Number.isNaN(dt.getTime())) return dt;
    return null;
  };

  const normalizeHeader = (body, defaults = {}) => ({
    nama_promosi: String(body.nama_promosi || "").trim(),
    deskripsi: body.deskripsi ? String(body.deskripsi).trim() : null,
    valid_from: parseDate(body.valid_from),
    valid_to: parseDate(body.valid_to),
    time_from: parseTime(body.time_from),
    time_to: parseTime(body.time_to),
    jenis_sumber: body.jenis_sumber ? String(body.jenis_sumber).trim() : null,
    barcode_bundling: body.barcode_bundling ? String(body.barcode_bundling).trim() : null,
    status_aktif: body.status_aktif === 0 || body.status_aktif === false ? 0 : 1,
    status_approval:
      [0, 1, 2, 3].includes(Number(body.status_approval))
        ? Number(body.status_approval)
        : 0,
    budget_total: body.budget_total != null ? Number(body.budget_total) : null,
    max_total_item: body.max_total_item != null ? Number(body.max_total_item) : null,
    max_total_redeem_trx: body.max_total_redeem_trx != null ? Number(body.max_total_redeem_trx) : null,
    redeem_mode: body.redeem_mode ? String(body.redeem_mode).trim() : "ONCE",
    max_redeem_times_per_trx:
      body.max_redeem_times_per_trx != null ? Number(body.max_redeem_times_per_trx) : null,
    max_redeem_per_customer:
      body.max_redeem_per_customer != null ? Number(body.max_redeem_per_customer) : null,
    redeem_scope_per_customer: body.redeem_scope_per_customer
      ? String(body.redeem_scope_per_customer).trim()
      : null,
    payment_scope: body.payment_scope ? String(body.payment_scope).trim() : "ALL",
    created_by: String(body.created_by || defaults.created_by || "Admin").trim(),
    updated_by: String(body.updated_by || defaults.updated_by || "Admin").trim(),
  });

  const validateHeader = (header) => {
    if (!header.nama_promosi) return "nama_promosi wajib diisi";
    if (!header.valid_from || !header.valid_to) return "valid_from dan valid_to wajib diisi";
    if (header.valid_from > header.valid_to) return "valid_from tidak boleh lebih besar dari valid_to";
    if ((header.time_from && !header.time_to) || (!header.time_from && header.time_to)) {
      return "time_from dan time_to harus diisi berpasangan";
    }
    if (header.time_from && header.time_to && header.time_from > header.time_to) {
      return "time_from tidak boleh lebih besar dari time_to";
    }
    return null;
  };

  const generateDocCode = async (trx, prefix) => {
    try {
      const req = trx.request();
      req.input("Prefix", sql.VarChar(10), prefix);
      req.input("ExecDate", sql.Date, null);
      req.input("UserCode", sql.Char(2), "88");
      req.input("BranchCode", sql.Char(2), "GW");
      req.input("PadLength", sql.Int, 6);
      req.input("Separator", sql.Char(1), ".");
      req.output("NextNo", sql.Int);
      req.output("GeneratedCode", sql.VarChar(50));
      const res = await req.execute("GWEN_GenerateDocCode");
      if (res.output?.GeneratedCode) return res.output.GeneratedCode;
    } catch (err) {
      fastify.log.error({ err }, "Failed generate doc code");
    }
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
    const rand = String(Math.floor(Math.random() * 1000)).padStart(3, "0");
    return `${prefix}.${stamp}${rand}`;
  };

  const generateDetailCode = (prefix) => {
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 17);
    const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
    return `${prefix}.${stamp}${rand}`;
  };

  const insertChildren = async (trx, kodePromosi, payload, { skipBundling = false } = {}) => {
    const targetToko = Array.isArray(payload.target_toko) ? payload.target_toko : [];
    for (const kode_toko of targetToko) {
      await trx
        .request()
        .input("kode_d_target_toko", sql.VarChar(50), generateDetailCode("PTK"))
        .input("kode_t_promosi", sql.VarChar(50), kodePromosi)
        .input("kode_toko", sql.VarChar(50), String(kode_toko))
        .query(
          `INSERT INTO dbo.GWEN_d_promosi_target_toko
           (kode_d_target_toko, kode_t_promosi, kode_toko)
           VALUES (@kode_d_target_toko, @kode_t_promosi, @kode_toko);`
        );
    }

    const paymentMethods = Array.isArray(payload.payment_methods) ? payload.payment_methods : [];
    for (const kode_payment_method of paymentMethods) {
      await trx
        .request()
        .input("kode_d_promosi_payment_method", sql.VarChar(50), generateDetailCode("PPM"))
        .input("kode_t_promosi", sql.VarChar(50), kodePromosi)
        .input("kode_payment_method", sql.VarChar(30), String(kode_payment_method))
        .query(
          `INSERT INTO dbo.GWEN_d_promosi_payment_method
           (kode_d_promosi_payment_method, kode_t_promosi, kode_payment_method)
           VALUES (@kode_d_promosi_payment_method, @kode_t_promosi, @kode_payment_method);`
        );
    }

    const ruleGroups = Array.isArray(payload.rule_groups) ? payload.rule_groups : [];
    for (const group of ruleGroups) {
      const kodeGroup = generateDetailCode("PRG");
      await trx
        .request()
        .input("kode_d_rule_group", sql.VarChar(50), kodeGroup)
        .input("kode_t_promosi", sql.VarChar(50), kodePromosi)
        .input("group_no", sql.Int, Number(group.group_no || 1))
        .input("group_operator", sql.VarChar(10), String(group.group_operator || "AND"))
        .input("rule_type", sql.VarChar(30), String(group.rule_type || "ITEM_COMBO"))
        .input("min_total_qty", sql.Int, group.min_total_qty != null ? Number(group.min_total_qty) : null)
        .input("min_total_value", sql.Decimal(18, 2), group.min_total_value != null ? Number(group.min_total_value) : null)
        .input("max_redeem_qty", sql.Int, group.max_redeem_qty != null ? Number(group.max_redeem_qty) : null)
        .input("max_redeem_value", sql.Decimal(18, 2), group.max_redeem_value != null ? Number(group.max_redeem_value) : null)
        .query(
          `INSERT INTO dbo.GWEN_d_promosi_rule_group
           (kode_d_rule_group, kode_t_promosi, group_no, group_operator, rule_type, min_total_qty, min_total_value,
            max_redeem_qty, max_redeem_value)
           VALUES (@kode_d_rule_group, @kode_t_promosi, @group_no, @group_operator, @rule_type,
                   @min_total_qty, @min_total_value, @max_redeem_qty, @max_redeem_value);`
        );

      const items = Array.isArray(group.items) ? group.items : [];
      for (const item of items) {
        await trx
          .request()
          .input("kode_d_rule_item", sql.VarChar(50), generateDetailCode("PRI"))
          .input("kode_d_rule_group", sql.VarChar(50), kodeGroup)
          .input("kode_barang_variant", sql.VarChar(50), String(item.kode_barang_variant || ""))
          .input("min_qty", sql.Int, Number(item.min_qty || 1))
          .input("max_qty", sql.Int, item.max_qty != null ? Number(item.max_qty) : null)
          .query(
            `INSERT INTO dbo.GWEN_d_promosi_rule_item
             (kode_d_rule_item, kode_d_rule_group, kode_barang_variant, min_qty, max_qty)
             VALUES (@kode_d_rule_item, @kode_d_rule_group, @kode_barang_variant, @min_qty, @max_qty);`
          );
      }
    }

    const benefits = Array.isArray(payload.benefits) ? payload.benefits : [];
    for (const benefit of benefits) {
      const kodeBenefit = generateDetailCode("PBF");
      await trx
        .request()
        .input("kode_d_benefit", sql.VarChar(50), kodeBenefit)
        .input("kode_t_promosi", sql.VarChar(50), kodePromosi)
        .input("benefit_type", sql.VarChar(30), String(benefit.benefit_type || "DISKON_NOMINAL"))
        .input("diskon_persen", sql.Decimal(10, 2), benefit.diskon_persen != null ? Number(benefit.diskon_persen) : null)
        .input("diskon_nominal", sql.Decimal(18, 2), benefit.diskon_nominal != null ? Number(benefit.diskon_nominal) : null)
        .input("apply_scope", sql.VarChar(30), String(benefit.apply_scope || "APPLY_TO_CART"))
        .input(
          "max_discount_value_per_trx",
          sql.Decimal(18, 2),
          benefit.max_discount_value_per_trx != null ? Number(benefit.max_discount_value_per_trx) : null
        )
        .input("rounding_mode", sql.VarChar(10), String(benefit.rounding_mode || "ROUND"))
        .input("rounding_step", sql.Int, Number(benefit.rounding_step || 1))
        .query(
          `INSERT INTO dbo.GWEN_d_promosi_benefit
           (kode_d_benefit, kode_t_promosi, benefit_type, diskon_persen, diskon_nominal, apply_scope,
            max_discount_value_per_trx, rounding_mode, rounding_step)
           VALUES (@kode_d_benefit, @kode_t_promosi, @benefit_type, @diskon_persen, @diskon_nominal, @apply_scope,
                   @max_discount_value_per_trx, @rounding_mode, @rounding_step);`
        );

      const bonusItems = Array.isArray(benefit.bonus_items) ? benefit.bonus_items : [];
      for (const item of bonusItems) {
        await trx
          .request()
          .input("kode_d_bonus_item", sql.VarChar(50), generateDetailCode("PBI"))
          .input("kode_d_benefit", sql.VarChar(50), kodeBenefit)
          .input("kode_barang_variant", sql.VarChar(50), String(item.kode_barang_variant || ""))
          .input("qty_bonus", sql.Int, Number(item.qty_bonus || 1))
          .query(
            `INSERT INTO dbo.GWEN_d_promosi_bonus_item
             (kode_d_bonus_item, kode_d_benefit, kode_barang_variant, qty_bonus)
             VALUES (@kode_d_bonus_item, @kode_d_benefit, @kode_barang_variant, @qty_bonus);`
          );
      }
    }

    const banners = Array.isArray(payload.banners) ? payload.banners : [];
    for (const banner of banners) {
      const createdAt = normalizeDateTimeForDb(banner.created_at) || new Date();
      await trx
        .request()
        .input("kode_d_banner", sql.VarChar(50), generateDetailCode("PBN"))
        .input("kode_t_promosi", sql.VarChar(50), kodePromosi)
        .input("is_show_tv", sql.Bit, banner.is_show_tv === 0 ? 0 : 1)
        .input("tv_priority", sql.Int, banner.tv_priority != null ? Number(banner.tv_priority) : null)
        .input("banner_type", sql.VarChar(10), String(banner.banner_type || "IMAGE"))
        .input("banner_url", sql.VarChar(500), String(banner.banner_url || ""))
        .input("banner_title", sql.VarChar(120), banner.banner_title ? String(banner.banner_title) : null)
        .input("banner_subtitle", sql.VarChar(200), banner.banner_subtitle ? String(banner.banner_subtitle) : null)
        .input("banner_cta", sql.VarChar(80), banner.banner_cta ? String(banner.banner_cta) : null)
        .input("banner_valid_from", sql.DateTime2, parseDate(banner.banner_valid_from))
        .input("banner_valid_to", sql.DateTime2, parseDate(banner.banner_valid_to))
        .input("is_active", sql.Bit, banner.is_active === 0 ? 0 : 1)
        .input("created_by", sql.VarChar(100), String(banner.created_by || "Admin"))
        .input("created_at", sql.DateTime2, createdAt)
        .query(
          `INSERT INTO dbo.GWEN_d_promosi_banner
           (kode_d_banner, kode_t_promosi, is_show_tv, tv_priority, banner_type, banner_url, banner_title,
            banner_subtitle, banner_cta, banner_valid_from, banner_valid_to, is_active, created_by, created_at)
           VALUES (@kode_d_banner, @kode_t_promosi, @is_show_tv, @tv_priority, @banner_type, @banner_url,
                   @banner_title, @banner_subtitle, @banner_cta, @banner_valid_from, @banner_valid_to,
                   @is_active, @created_by, @created_at);`
        );
    }

    // Bundling records
    const bundlingItems = Array.isArray(payload.bundling_items) ? payload.bundling_items : [];
    const bundlingHeader = payload.bundling_header || null;
    const barcodeBundling = String(
      payload.barcode_bundling || bundlingHeader?.barcode_bundling || payload.header?.barcode_bundling || ""
    ).trim();
    if (!skipBundling && (bundlingItems.length > 0 || barcodeBundling)) {
      let totalReal = Number(payload.total_harga_real ?? bundlingHeader?.total_harga_real ?? 0);
      let totalBundling = Number(payload.total_harga_bundling ?? bundlingHeader?.total_harga_bundling ?? 0);

      if (!totalReal || !totalBundling) {
        totalReal = bundlingItems.reduce((acc, it) => acc + (Number(it.harga_real || 0) * Number(it.qty || 1)), 0);
        totalBundling = bundlingItems.reduce((acc, it) => acc + (Number(it.harga_promo || 0) * Number(it.qty || 1)), 0);
      }
      const totalDiskon = Math.max(0, totalReal - totalBundling);
      const isBatal = Number(bundlingHeader?.is_batal || payload.is_batal || 0) === 1 ? 1 : 0;
      const canceledBy = bundlingHeader?.canceled_by ? String(bundlingHeader.canceled_by).trim() : null;
      const canceledAt = normalizeDateTimeForDb(bundlingHeader?.canceled_at);
      const cancelReason = bundlingHeader?.cancel_reason ? String(bundlingHeader.cancel_reason).trim() : null;

      if (barcodeBundling) {
        await trx
          .request()
          .input("kode_t_promosi", sql.VarChar(50), kodePromosi)
          .input("barcode_bundling", sql.VarChar(50), barcodeBundling)
          .input("total_harga_real", sql.Decimal(18, 2), totalReal)
          .input("total_harga_bundling", sql.Decimal(18, 2), totalBundling)
          .input("total_diskon", sql.Decimal(18, 2), totalDiskon)
          .input("is_batal", sql.Bit, isBatal)
          .input("canceled_by", sql.VarChar(100), canceledBy)
          .input("canceled_at", sql.DateTime2, canceledAt)
          .input("cancel_reason", sql.VarChar(255), cancelReason)
          .query(`
            IF OBJECT_ID('dbo.GWEN_t_promosi_bundling', 'U') IS NOT NULL
            BEGIN
              INSERT INTO dbo.GWEN_t_promosi_bundling
              (kode_t_promosi, barcode_bundling, total_harga_real, total_harga_bundling, total_diskon,
               is_batal, canceled_by, canceled_at, cancel_reason)
              VALUES (@kode_t_promosi, @barcode_bundling, @total_harga_real, @total_harga_bundling, @total_diskon,
                      @is_batal, @canceled_by, @canceled_at, @cancel_reason);
            END
          `);
      }

      for (const item of bundlingItems) {
        const qty = Number(item.qty || 1);
        const hargaReal = Number(item.harga_real || 0);
        const hargaPromo = Number(item.harga_promo || 0);
        const subtotalReal = hargaReal * qty;
        const subtotalPromo = hargaPromo * qty;
        const diskonItem = Math.max(0, subtotalReal - subtotalPromo);

        await trx
          .request()
          .input("kode_t_promosi", sql.VarChar(50), kodePromosi)
          .input("kode_barang_variant", sql.VarChar(50), String(item.kode_barang_variant || ""))
          .input("nama_barang", sql.VarChar(255), item.nama_barang ? String(item.nama_barang).trim() : null)
          .input("nama_varian", sql.VarChar(255), item.nama_varian ? String(item.nama_varian).trim() : null)
          .input("barcode_varian", sql.VarChar(100), item.barcode_varian ? String(item.barcode_varian).trim() : null)
          .input("qty", sql.Int, qty)
          .input("harga_real", sql.Decimal(18, 2), hargaReal)
          .input("harga_promo", sql.Decimal(18, 2), hargaPromo)
          .input("subtotal_real", sql.Decimal(18, 2), subtotalReal)
          .input("subtotal_promo", sql.Decimal(18, 2), subtotalPromo)
          .input("diskon_item", sql.Decimal(18, 2), diskonItem)
          .query(`
            IF OBJECT_ID('dbo.GWEN_d_promosi_bundling_item', 'U') IS NOT NULL
            BEGIN
              INSERT INTO dbo.GWEN_d_promosi_bundling_item
              (kode_t_promosi, kode_barang_variant, nama_barang, nama_varian, barcode_varian,
               qty, harga_real, harga_promo, subtotal_real, subtotal_promo, diskon_item)
              VALUES (@kode_t_promosi, @kode_barang_variant, @nama_barang, @nama_varian, @barcode_varian,
                      @qty, @harga_real, @harga_promo, @subtotal_real, @subtotal_promo, @diskon_item);
            END
          `);
      }
    }
  };

  const deleteChildren = async (trx, kodePromosi, { skipBundling = false } = {}) => {
    await trx
      .request()
      .input("kode_t_promosi", sql.VarChar(50), kodePromosi)
      .query(
        `DELETE FROM dbo.GWEN_d_promosi_bonus_item
         WHERE kode_d_benefit IN (
           SELECT kode_d_benefit FROM dbo.GWEN_d_promosi_benefit WHERE kode_t_promosi = @kode_t_promosi
         );
         DELETE FROM dbo.GWEN_d_promosi_benefit WHERE kode_t_promosi = @kode_t_promosi;
         DELETE FROM dbo.GWEN_d_promosi_rule_item
         WHERE kode_d_rule_group IN (
           SELECT kode_d_rule_group FROM dbo.GWEN_d_promosi_rule_group WHERE kode_t_promosi = @kode_t_promosi
         );
         DELETE FROM dbo.GWEN_d_promosi_rule_group WHERE kode_t_promosi = @kode_t_promosi;
         DELETE FROM dbo.GWEN_d_promosi_payment_method WHERE kode_t_promosi = @kode_t_promosi;
         DELETE FROM dbo.GWEN_d_promosi_target_toko WHERE kode_t_promosi = @kode_t_promosi;
         DELETE FROM dbo.GWEN_d_promosi_banner WHERE kode_t_promosi = @kode_t_promosi;
         ${
           skipBundling
             ? ""
             : `IF OBJECT_ID('dbo.GWEN_d_promosi_bundling_item', 'U') IS NOT NULL
                  DELETE FROM dbo.GWEN_d_promosi_bundling_item WHERE kode_t_promosi = @kode_t_promosi;
                IF OBJECT_ID('dbo.GWEN_t_promosi_bundling', 'U') IS NOT NULL
                  DELETE FROM dbo.GWEN_t_promosi_bundling WHERE kode_t_promosi = @kode_t_promosi;`
         }`
      );
  };

  const fetchPromoDetail = async (kode) => {
    const headerRes = await pool
      .request()
      .input("kode_t_promosi", sql.VarChar(50), kode)
      .query(`SELECT * FROM dbo.GWEN_t_promosi WHERE kode_t_promosi = @kode_t_promosi;`);
    if (!headerRes.recordset?.length) return null;

    const payload = {
      header: headerRes.recordset[0],
      target_toko: [],
      payment_methods: [],
      rule_groups: [],
      benefits: [],
      banners: [],
    };

    const targetRes = await pool
      .request()
      .input("kode_t_promosi", sql.VarChar(50), kode)
      .query(`SELECT kode_toko FROM dbo.GWEN_d_promosi_target_toko WHERE kode_t_promosi = @kode_t_promosi;`);
    payload.target_toko = targetRes.recordset?.map((row) => row.kode_toko) || [];

    const paymentRes = await pool
      .request()
      .input("kode_t_promosi", sql.VarChar(50), kode)
      .query(
        `SELECT kode_payment_method
         FROM dbo.GWEN_d_promosi_payment_method
         WHERE kode_t_promosi = @kode_t_promosi;`
      );
    payload.payment_methods = paymentRes.recordset?.map((row) => row.kode_payment_method) || [];

    const groupsRes = await pool
      .request()
      .input("kode_t_promosi", sql.VarChar(50), kode)
      .query(
        `SELECT * FROM dbo.GWEN_d_promosi_rule_group
         WHERE kode_t_promosi = @kode_t_promosi
         ORDER BY group_no;`
      );
    const itemsRes = await pool
      .request()
      .input("kode_t_promosi", sql.VarChar(50), kode)
      .query(
        `SELECT
           ri.*,
           v.nama_varian,
           v.kode_varian,
           v.barcode_varian,
           b.nama AS nama_barang,
           b.kode_barang
         FROM dbo.GWEN_d_promosi_rule_item ri
         JOIN dbo.GWEN_d_promosi_rule_group rg
           ON rg.kode_d_rule_group = ri.kode_d_rule_group
         LEFT JOIN dbo.m_barang_varian v
           ON v.kode_barang_variant COLLATE DATABASE_DEFAULT = ri.kode_barang_variant COLLATE DATABASE_DEFAULT
         LEFT JOIN dbo.m_barang b
           ON b.id_barang = v.id_barang
         WHERE rg.kode_t_promosi = @kode_t_promosi;`
      );
    payload.rule_groups =
      groupsRes.recordset?.map((group) => ({
        ...group,
        items: itemsRes.recordset?.filter((item) => item.kode_d_rule_group === group.kode_d_rule_group) || [],
      })) || [];

    const benefitRes = await pool
      .request()
      .input("kode_t_promosi", sql.VarChar(50), kode)
      .query(
        `SELECT * FROM dbo.GWEN_d_promosi_benefit
         WHERE kode_t_promosi = @kode_t_promosi;`
      );
    const bonusRes = await pool
      .request()
      .input("kode_t_promosi", sql.VarChar(50), kode)
      .query(
        `SELECT bi.*
         FROM dbo.GWEN_d_promosi_bonus_item bi
         JOIN dbo.GWEN_d_promosi_benefit b
           ON b.kode_d_benefit = bi.kode_d_benefit
         WHERE b.kode_t_promosi = @kode_t_promosi;`
      );
    payload.benefits =
      benefitRes.recordset?.map((benefit) => ({
        ...benefit,
        bonus_items: bonusRes.recordset?.filter((row) => row.kode_d_benefit === benefit.kode_d_benefit) || [],
      })) || [];

    const bannerRes = await pool
      .request()
      .input("kode_t_promosi", sql.VarChar(50), kode)
      .query(
        `SELECT * FROM dbo.GWEN_d_promosi_banner
         WHERE kode_t_promosi = @kode_t_promosi
         ORDER BY created_at DESC;`
      );
    payload.banners = bannerRes.recordset || [];

      const bundlingHeaderRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`SELECT * FROM dbo.GWEN_t_promosi_bundling WHERE kode_t_promosi = @kode_t_promosi;`);
      
      const bundlingItemsRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`SELECT * FROM dbo.GWEN_d_promosi_bundling_item WHERE kode_t_promosi = @kode_t_promosi ORDER BY id ASC;`);

      payload.bundling_header = bundlingHeaderRes.recordset?.[0] || null;
      payload.bundling_items = bundlingItemsRes.recordset || [];
      if (payload.bundling_header?.barcode_bundling) {
        payload.header.barcode_bundling = payload.bundling_header.barcode_bundling;
      }
      if (payload.bundling_header?.is_batal) {
        payload.header.status_approval = 3;
        payload.header.rejected_by = payload.bundling_header.canceled_by || payload.header.rejected_by;
        payload.header.rejected_at = payload.bundling_header.canceled_at || payload.header.rejected_at;
        payload.header.catatan_approval = payload.bundling_header.cancel_reason || payload.header.catatan_approval;
      }


    return payload;
  };

  const upsertPromoHeaderToTarget = async (trx, header) => {
    const numberOrZero = (value) => {
      const numeric = Number(value);
      return Number.isFinite(numeric) ? numeric : 0;
    };
    const req = trx.request();
    req.input("kode_t_promosi", sql.VarChar(50), header.kode_t_promosi);
    req.input("nama_promosi", sql.VarChar(200), header.nama_promosi);
    req.input("deskripsi", sql.VarChar(255), header.deskripsi || null);
    req.input("valid_from", sql.DateTime2, normalizeDateTimeForDb(header.valid_from));
    req.input("valid_to", sql.DateTime2, normalizeDateTimeForDb(header.valid_to));
    req.input("time_from", sql.VarChar(8), formatTimeForDb(header.time_from));
    req.input("time_to", sql.VarChar(8), formatTimeForDb(header.time_to));
    req.input("jenis_sumber", sql.VarChar(20), header.jenis_sumber || null);
    req.input("barcode_bundling", sql.VarChar(50), header.barcode_bundling || null);
    req.input("status_aktif", sql.Bit, Number(header.status_aktif) === 1 ? 1 : 0);
    const kasirApproval = Number(header.status_approval || 0) === 3 ? 2 : Number(header.status_approval || 0);
    req.input("status_approval", sql.Int, kasirApproval);
    req.input("budget_total", sql.Decimal(18, 2), header.budget_total != null ? Number(header.budget_total) : null);
    req.input("budget_terpakai", sql.Decimal(18, 2), numberOrZero(header.budget_terpakai));
    req.input("max_total_item", sql.Int, header.max_total_item != null ? Number(header.max_total_item) : null);
    req.input("total_item_terpakai", sql.Int, numberOrZero(header.total_item_terpakai));
    req.input("max_total_redeem_trx", sql.Int, header.max_total_redeem_trx != null ? Number(header.max_total_redeem_trx) : null);
    req.input("total_redeem_trx_used", sql.Int, numberOrZero(header.total_redeem_trx_used));
    req.input("redeem_mode", sql.VarChar(10), header.redeem_mode || "ONCE");
    req.input("max_redeem_times_per_trx", sql.Int, header.max_redeem_times_per_trx != null ? Number(header.max_redeem_times_per_trx) : null);
    req.input("max_redeem_per_customer", sql.Int, header.max_redeem_per_customer != null ? Number(header.max_redeem_per_customer) : null);
    req.input("redeem_scope_per_customer", sql.VarChar(20), header.redeem_scope_per_customer || null);
    req.input("payment_scope", sql.VarChar(10), header.payment_scope || "ALL");
    req.input("created_by", sql.VarChar(100), header.created_by || "Admin");
    req.input("created_at", sql.DateTime2, normalizeDateTimeForDb(header.created_at));
    req.input("updated_by", sql.VarChar(100), header.updated_by || "Admin");
    req.input("updated_at", sql.DateTime2, normalizeDateTimeForDb(header.updated_at));
    req.input("approved_by", sql.VarChar(100), header.approved_by || null);
    req.input("approved_at", sql.DateTime2, normalizeDateTimeForDb(header.approved_at));
    req.input("rejected_by", sql.VarChar(100), header.rejected_by || null);
    req.input("rejected_at", sql.DateTime2, normalizeDateTimeForDb(header.rejected_at));
    req.input("catatan_approval", sql.VarChar(255), header.catatan_approval || null);
    req.input("is_archived", sql.Bit, Number(header.is_archived) === 1 ? 1 : 0);
    req.input("archived_by", sql.VarChar(100), header.archived_by || null);
    req.input("archived_at", sql.DateTime2, normalizeDateTimeForDb(header.archived_at));
    req.input("archive_note", sql.VarChar(255), header.archive_note || null);

    const existsRes = await req.query(
      `SELECT TOP 1 kode_t_promosi FROM dbo.GWEN_t_promosi WHERE kode_t_promosi = @kode_t_promosi;`
    );
    if (existsRes.recordset?.length) {
      await trx
        .request()
        .input("kode_t_promosi", sql.VarChar(50), header.kode_t_promosi)
        .input("nama_promosi", sql.VarChar(200), header.nama_promosi)
        .input("deskripsi", sql.VarChar(255), header.deskripsi || null)
        .input("valid_from", sql.DateTime2, normalizeDateTimeForDb(header.valid_from))
        .input("valid_to", sql.DateTime2, normalizeDateTimeForDb(header.valid_to))
        .input("time_from", sql.VarChar(8), formatTimeForDb(header.time_from))
        .input("time_to", sql.VarChar(8), formatTimeForDb(header.time_to))
        .input("jenis_sumber", sql.VarChar(20), header.jenis_sumber || null)
        .input("barcode_bundling", sql.VarChar(50), header.barcode_bundling || null)
        .input("status_aktif", sql.Bit, Number(header.status_aktif) === 1 ? 1 : 0)
        .input("status_approval", sql.Int, kasirApproval)
        .input("budget_total", sql.Decimal(18, 2), header.budget_total != null ? Number(header.budget_total) : null)
        .input("budget_terpakai", sql.Decimal(18, 2), numberOrZero(header.budget_terpakai))
        .input("max_total_item", sql.Int, header.max_total_item != null ? Number(header.max_total_item) : null)
        .input("total_item_terpakai", sql.Int, numberOrZero(header.total_item_terpakai))
        .input("max_total_redeem_trx", sql.Int, header.max_total_redeem_trx != null ? Number(header.max_total_redeem_trx) : null)
        .input("total_redeem_trx_used", sql.Int, numberOrZero(header.total_redeem_trx_used))
        .input("redeem_mode", sql.VarChar(10), header.redeem_mode || "ONCE")
        .input("max_redeem_times_per_trx", sql.Int, header.max_redeem_times_per_trx != null ? Number(header.max_redeem_times_per_trx) : null)
        .input("max_redeem_per_customer", sql.Int, header.max_redeem_per_customer != null ? Number(header.max_redeem_per_customer) : null)
        .input("redeem_scope_per_customer", sql.VarChar(20), header.redeem_scope_per_customer || null)
        .input("payment_scope", sql.VarChar(10), header.payment_scope || "ALL")
        .input("updated_by", sql.VarChar(100), header.updated_by || "Admin")
        .input("updated_at", sql.DateTime2, normalizeDateTimeForDb(header.updated_at) || new Date())
        .input("approved_by", sql.VarChar(100), header.approved_by || null)
        .input("approved_at", sql.DateTime2, normalizeDateTimeForDb(header.approved_at))
        .input("rejected_by", sql.VarChar(100), header.rejected_by || null)
        .input("rejected_at", sql.DateTime2, normalizeDateTimeForDb(header.rejected_at))
        .input("catatan_approval", sql.VarChar(255), header.catatan_approval || null)
        .input("is_archived", sql.Bit, Number(header.is_archived) === 1 ? 1 : 0)
        .input("archived_by", sql.VarChar(100), header.archived_by || null)
        .input("archived_at", sql.DateTime2, normalizeDateTimeForDb(header.archived_at))
        .input("archive_note", sql.VarChar(255), header.archive_note || null)
        .query(
          `UPDATE dbo.GWEN_t_promosi
           SET nama_promosi = @nama_promosi,
               deskripsi = @deskripsi,
               valid_from = @valid_from,
               valid_to = @valid_to,
               time_from = @time_from,
               time_to = @time_to,
               jenis_sumber = @jenis_sumber,
               status_aktif = @status_aktif,
               status_approval = @status_approval,
               budget_total = @budget_total,
               budget_terpakai = @budget_terpakai,
               max_total_item = @max_total_item,
               total_item_terpakai = @total_item_terpakai,
               max_total_redeem_trx = @max_total_redeem_trx,
               total_redeem_trx_used = @total_redeem_trx_used,
               redeem_mode = @redeem_mode,
               max_redeem_times_per_trx = @max_redeem_times_per_trx,
               max_redeem_per_customer = @max_redeem_per_customer,
               redeem_scope_per_customer = @redeem_scope_per_customer,
               payment_scope = @payment_scope,
               updated_by = @updated_by,
               updated_at = @updated_at,
               approved_by = @approved_by,
               approved_at = @approved_at,
               rejected_by = @rejected_by,
               rejected_at = @rejected_at,
               catatan_approval = @catatan_approval,
               is_archived = @is_archived,
               archived_by = @archived_by,
               archived_at = @archived_at,
               archive_note = @archive_note
           WHERE kode_t_promosi = @kode_t_promosi;
           IF COL_LENGTH('dbo.GWEN_t_promosi', 'barcode_bundling') IS NOT NULL
             EXEC sp_executesql N'UPDATE dbo.GWEN_t_promosi SET barcode_bundling = @bb WHERE kode_t_promosi = @kp;',
               N'@bb VARCHAR(50), @kp VARCHAR(50)', @bb = @barcode_bundling, @kp = @kode_t_promosi;`
        );
      return;
    }

    await trx
      .request()
      .input("kode_t_promosi", sql.VarChar(50), header.kode_t_promosi)
      .input("nama_promosi", sql.VarChar(200), header.nama_promosi)
      .input("deskripsi", sql.VarChar(255), header.deskripsi || null)
      .input("valid_from", sql.DateTime2, normalizeDateTimeForDb(header.valid_from))
      .input("valid_to", sql.DateTime2, normalizeDateTimeForDb(header.valid_to))
      .input("time_from", sql.VarChar(8), formatTimeForDb(header.time_from))
      .input("time_to", sql.VarChar(8), formatTimeForDb(header.time_to))
      .input("jenis_sumber", sql.VarChar(20), header.jenis_sumber || null)
      .input("barcode_bundling", sql.VarChar(50), header.barcode_bundling || null)
      .input("status_aktif", sql.Bit, Number(header.status_aktif) === 1 ? 1 : 0)
      .input("status_approval", sql.Int, kasirApproval)
      .input("budget_total", sql.Decimal(18, 2), header.budget_total != null ? Number(header.budget_total) : null)
      .input("budget_terpakai", sql.Decimal(18, 2), numberOrZero(header.budget_terpakai))
      .input("max_total_item", sql.Int, header.max_total_item != null ? Number(header.max_total_item) : null)
      .input("total_item_terpakai", sql.Int, numberOrZero(header.total_item_terpakai))
      .input("max_total_redeem_trx", sql.Int, header.max_total_redeem_trx != null ? Number(header.max_total_redeem_trx) : null)
      .input("total_redeem_trx_used", sql.Int, numberOrZero(header.total_redeem_trx_used))
      .input("redeem_mode", sql.VarChar(10), header.redeem_mode || "ONCE")
      .input("max_redeem_times_per_trx", sql.Int, header.max_redeem_times_per_trx != null ? Number(header.max_redeem_times_per_trx) : null)
      .input("max_redeem_per_customer", sql.Int, header.max_redeem_per_customer != null ? Number(header.max_redeem_per_customer) : null)
      .input("redeem_scope_per_customer", sql.VarChar(20), header.redeem_scope_per_customer || null)
      .input("payment_scope", sql.VarChar(10), header.payment_scope || "ALL")
      .input("created_by", sql.VarChar(100), header.created_by || "Admin")
      .input("created_at", sql.DateTime2, normalizeDateTimeForDb(header.created_at) || new Date())
      .input("updated_by", sql.VarChar(100), header.updated_by || "Admin")
      .input("updated_at", sql.DateTime2, normalizeDateTimeForDb(header.updated_at) || new Date())
      .input("approved_by", sql.VarChar(100), header.approved_by || null)
      .input("approved_at", sql.DateTime2, normalizeDateTimeForDb(header.approved_at))
      .input("rejected_by", sql.VarChar(100), header.rejected_by || null)
      .input("rejected_at", sql.DateTime2, normalizeDateTimeForDb(header.rejected_at))
      .input("catatan_approval", sql.VarChar(255), header.catatan_approval || null)
      .input("is_archived", sql.Bit, Number(header.is_archived) === 1 ? 1 : 0)
      .input("archived_by", sql.VarChar(100), header.archived_by || null)
      .input("archived_at", sql.DateTime2, normalizeDateTimeForDb(header.archived_at))
      .input("archive_note", sql.VarChar(255), header.archive_note || null)
      .query(
        `INSERT INTO dbo.GWEN_t_promosi (
           kode_t_promosi, nama_promosi, deskripsi, valid_from, valid_to, time_from, time_to, jenis_sumber,
           status_aktif, status_approval, budget_total, max_total_item, max_total_redeem_trx,
           budget_terpakai, total_item_terpakai, total_redeem_trx_used,
           redeem_mode, max_redeem_times_per_trx, max_redeem_per_customer, redeem_scope_per_customer,
           payment_scope, created_by, created_at, updated_by, updated_at,
           approved_by, approved_at, rejected_by, rejected_at, catatan_approval,
           is_archived, archived_by, archived_at, archive_note
         )
         VALUES (
           @kode_t_promosi, @nama_promosi, @deskripsi, @valid_from, @valid_to, @time_from, @time_to, @jenis_sumber,
           @status_aktif, @status_approval, @budget_total, @max_total_item, @max_total_redeem_trx,
           @budget_terpakai, @total_item_terpakai, @total_redeem_trx_used,
           @redeem_mode, @max_redeem_times_per_trx, @max_redeem_per_customer, @redeem_scope_per_customer,
           @payment_scope, @created_by, @created_at, @updated_by, @updated_at,
           @approved_by, @approved_at, @rejected_by, @rejected_at, @catatan_approval,
           @is_archived, @archived_by, @archived_at, @archive_note
         );
         IF COL_LENGTH('dbo.GWEN_t_promosi', 'barcode_bundling') IS NOT NULL
           EXEC sp_executesql N'UPDATE dbo.GWEN_t_promosi SET barcode_bundling = @bb WHERE kode_t_promosi = @kp;',
             N'@bb VARCHAR(50), @kp VARCHAR(50)', @bb = @barcode_bundling, @kp = @kode_t_promosi;`
      );
  };

  const syncPromoPayloadToKasir = async ({
    kode,
    payload,
    kasirTargets,
    sendProgress,
    promoIndex = 1,
    promoTotal = 1,
    connectedTargetPools = null,
  }) => {
    const results = await Promise.all(kasirTargets.map(async (target, index) => {
      sendProgress?.({
        type: "kasir_start",
        promo_index: promoIndex,
        promo_total: promoTotal,
        index: index + 1,
        total: kasirTargets.length,
        label: target.label,
        server: target.server,
        database: target.database_name,
      });
      const poolEntry = connectedTargetPools?.get(target.database_name);
      const targetPool = poolEntry?.pool || createKasirPool({ sql, target, requestTimeout: 60000, connectionTimeout: 30000 });
      try {
        if (poolEntry?.error) throw poolEntry.error;
        if (!poolEntry) await targetPool.connect();
        const trx = new sql.Transaction(targetPool);
        await trx.begin();
        try {
          await upsertPromoHeaderToTarget(trx, payload.header);
          await deleteChildren(trx, kode, { skipBundling: false });
          await insertChildren(trx, kode, payload, { skipBundling: false });
          await trx.commit();
          const result = {
            label: target.label,
            server: target.server,
            database: target.database_name,
            ok: true,
          };
          sendProgress?.({
            type: "kasir_complete",
            promo_index: promoIndex,
            promo_total: promoTotal,
            index: index + 1,
            total: kasirTargets.length,
            ...result,
          });
          return result;
        } catch (err) {
          await trx.rollback().catch(() => {});
          throw err;
        }
      } catch (err) {
        const result = {
          label: target.label,
          server: target.server,
          database: target.database_name,
          ok: false,
          error: err?.originalError?.info?.message || err?.message || "Gagal sync promosi",
        };
        sendProgress?.({
          type: "kasir_complete",
          promo_index: promoIndex,
          promo_total: promoTotal,
          index: index + 1,
          total: kasirTargets.length,
          ...result,
        });
        return result;
      } finally {
        if (!poolEntry) await targetPool.close().catch(() => {});
      }
    }));

    return results;
  };

  const connectKasirTargetWithRetry = async ({ target, attempts = 2, connectionTimeout = 15000, poolMax = 1 }) => {
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const targetPool = createKasirPool({
        sql,
        target,
        requestTimeout: 60000,
        connectionTimeout,
        poolMax,
      });
      try {
        await targetPool.connect();
        return { pool: targetPool, attempt };
      } catch (err) {
        lastError = err;
        await targetPool.close().catch(() => {});
      }
    }
    throw lastError;
  };

  fastify.get("/", async (request, reply) => {
    const { status, aktif, toko, q, barcode, bundle_only, date_from, date_to } = request.query || {};
    try {
      const req = pool.request();
      req.input("q", sql.VarChar(200), q ? `%${q}%` : null);
      req.input("status", sql.Int, status != null ? Number(status) : null);
      req.input("aktif", sql.Int, aktif != null ? Number(aktif) : null);
      req.input("kode_toko", sql.VarChar(50), toko || null);
      req.input("barcode", sql.VarChar(100), barcode ? String(barcode).trim() : null);
      req.input("date_from", sql.Date, date_from ? parseDate(String(date_from)) : null);
      req.input("date_to", sql.Date, date_to ? parseDate(String(date_to)) : null);
      req.input(
        "bundle_only",
        sql.Bit,
        bundle_only != null && String(bundle_only).trim() !== ""
          ? Number(bundle_only) ? 1 : 0
          : null
      );

      const res = await req.query(
        `SELECT
           p.kode_t_promosi,
           p.nama_promosi,
           p.deskripsi,
           p.valid_from,
           p.valid_to,
           p.time_from,
           p.time_to,
           p.jenis_sumber,
           p.status_aktif,
           CASE WHEN ISNULL(pb.is_batal, 0) = 1 THEN 3 ELSE p.status_approval END AS status_approval,
           p.approved_by,
           p.approved_at,
           p.rejected_by,
           p.rejected_at,
           COALESCE(pb.cancel_reason, p.catatan_approval) AS catatan_approval,
           ISNULL(pb.is_batal, 0) AS is_batal,
           pb.canceled_by,
           pb.canceled_at,
           p.budget_total,
           COALESCE(promo_usage.total_discount, p.budget_terpakai, 0) AS budget_terpakai,
           p.max_total_item,
           p.total_item_terpakai,
           p.max_total_redeem_trx,
           p.total_redeem_trx_used,
           p.payment_scope,
           COALESCE(pb.barcode_bundling, p.barcode_bundling) AS barcode_bundling,
           pb.total_harga_real,
           pb.total_harga_bundling,
           pb.total_diskon,
           (SELECT COUNT(*) FROM dbo.GWEN_d_promosi_bundling_item bi WHERE bi.kode_t_promosi = p.kode_t_promosi) AS total_bundling_items,
           (
             SELECT STRING_AGG(t.kode_toko, ',')
             FROM dbo.GWEN_d_promosi_target_toko t
             WHERE t.kode_t_promosi = p.kode_t_promosi
           ) AS target_toko,
           (
             SELECT STRING_AGG(
               CONCAT(
                 b.benefit_type,
                 ':',
                 CASE
                   WHEN b.benefit_type = 'DISKON_PERSEN' THEN CAST(ISNULL(b.diskon_persen, 0) AS VARCHAR(20)) + '%'
                   WHEN b.benefit_type = 'DISKON_NOMINAL' THEN CAST(ISNULL(b.diskon_nominal, 0) AS VARCHAR(20))
                   ELSE ''
                 END
               ),
               ','
             )
             FROM dbo.GWEN_d_promosi_benefit b
             WHERE b.kode_t_promosi = p.kode_t_promosi
           ) AS benefit_info,
           (
             SELECT TOP 1 bnr.banner_url
             FROM dbo.GWEN_d_promosi_banner bnr
             WHERE bnr.kode_t_promosi = p.kode_t_promosi AND ISNULL(bnr.is_active, 1) = 1
             ORDER BY bnr.created_at DESC
           ) AS banner_url,
           p.is_archived,
           p.created_by,
           p.created_at,
           p.updated_by,
           p.updated_at
         FROM dbo.GWEN_t_promosi p
          LEFT JOIN dbo.GWEN_t_promosi_bundling pb ON pb.kode_t_promosi = p.kode_t_promosi
         LEFT JOIN (
           SELECT
             LTRIM(RTRIM(promo_code)) AS promo_code,
             SUM(CAST(ISNULL(discount, 0) AS decimal(18,2))) AS total_discount
           FROM dbo.pos_transaction_item_promos_central
           WHERE ISNULL(is_active, 1) = 1
           GROUP BY LTRIM(RTRIM(promo_code))
         ) promo_usage ON promo_usage.promo_code = p.kode_t_promosi
         WHERE (@q IS NULL OR p.nama_promosi LIKE @q OR p.deskripsi LIKE @q OR pb.barcode_bundling LIKE @q OR p.barcode_bundling LIKE @q)
           AND (@status IS NULL OR (CASE WHEN ISNULL(pb.is_batal, 0) = 1 THEN 3 ELSE p.status_approval END) = @status)
           AND (@aktif IS NULL OR p.status_aktif = @aktif)
           AND (@date_from IS NULL OR CONVERT(date, p.valid_to) >= @date_from)
           AND (@date_to IS NULL OR CONVERT(date, p.valid_from) <= @date_to)
           AND (@kode_toko IS NULL OR EXISTS (
             SELECT 1 FROM dbo.GWEN_d_promosi_target_toko t
             WHERE t.kode_t_promosi = p.kode_t_promosi AND t.kode_toko = @kode_toko
           ))
           AND (
             @barcode IS NULL OR EXISTS (
               SELECT 1
               FROM dbo.GWEN_d_promosi_rule_item ri
               JOIN dbo.GWEN_d_promosi_rule_group rg ON rg.kode_d_rule_group = ri.kode_d_rule_group
               JOIN dbo.m_barang_varian v ON v.kode_barang_variant = ri.kode_barang_variant
               WHERE rg.kode_t_promosi = p.kode_t_promosi
                 AND (
                   LTRIM(RTRIM(v.barcode_varian)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(@barcode)) COLLATE DATABASE_DEFAULT
                   OR LTRIM(RTRIM(v.kode_varian)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(@barcode)) COLLATE DATABASE_DEFAULT
                   OR LTRIM(RTRIM(v.kode_barang_variant)) COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(@barcode)) COLLATE DATABASE_DEFAULT
                 )
             )
           )
           AND (
             @barcode IS NULL OR (
               ISNULL(p.status_approval, 0) = 1
               AND ISNULL(p.status_aktif, 0) = 1
               AND CONVERT(date, GETDATE()) BETWEEN CONVERT(date, p.valid_from) AND CONVERT(date, p.valid_to)
               AND (
                 p.time_from IS NULL OR p.time_to IS NULL
                 OR CONVERT(time, GETDATE()) BETWEEN CONVERT(time, p.time_from) AND CONVERT(time, p.time_to)
               )
             )
           )
           AND (
             (@bundle_only = 1 AND UPPER(LTRIM(RTRIM(ISNULL(p.jenis_sumber, '')))) = 'BUNDLING')
             OR
             (ISNULL(@bundle_only, 0) = 0 AND UPPER(LTRIM(RTRIM(ISNULL(p.jenis_sumber, '')))) <> 'BUNDLING')
           )
         ORDER BY p.created_at DESC, p.kode_t_promosi DESC;`
      );
      return reply.send(res.recordset || []);
    } catch (err) {
      fastify.log.error({ err }, "Failed fetch promosi list");
      return reply.code(500).send({ message: "Gagal memuat promosi" });
    }
  });

  
  fastify.get("/generate-bundle-barcode", async (_request, reply) => {
    try {
      const now = new Date();
      const yy = String(now.getFullYear()).slice(-2);
      const mm = String(now.getMonth() + 1).padStart(2, "0");
      const dd = String(now.getDate()).padStart(2, "0");
      const prefix = `BDL${yy}${mm}${dd}`;

      const res = await pool
        .request()
        .input("prefix", sql.VarChar(30), `${prefix}%`)
        .query(`
          SELECT barcode_bundling FROM dbo.GWEN_t_promosi_bundling
          WHERE barcode_bundling LIKE @prefix
          UNION
          SELECT barcode_bundling FROM dbo.GWEN_t_promosi
          WHERE barcode_bundling LIKE @prefix
        `);

      const existing = new Set(res.recordset.map((r) => String(r.barcode_bundling || "").trim()));
      let seq = 1;
      let candidate = `${prefix}${String(seq).padStart(3, "0")}`;
      while (existing.has(candidate)) {
        seq++;
        candidate = `${prefix}${String(seq).padStart(3, "0")}`;
      }
      return reply.send({ barcode: candidate });
    } catch (err) {
      fastify.log.error({ err }, "Failed generate bundle barcode");
      return reply.code(500).send({ message: "Gagal generate barcode bundling" });
    }
  });

  fastify.get("/:id", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    try {
      const headerRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`
          SELECT
            p.*,
            COALESCE(promo_usage.total_discount, p.budget_terpakai, 0) AS budget_terpakai
          FROM dbo.GWEN_t_promosi p
          LEFT JOIN dbo.GWEN_t_promosi_bundling pb ON pb.kode_t_promosi = p.kode_t_promosi
          LEFT JOIN (
            SELECT
              LTRIM(RTRIM(promo_code)) AS promo_code,
              SUM(CAST(ISNULL(discount, 0) AS decimal(18,2))) AS total_discount
            FROM dbo.pos_transaction_item_promos_central
            WHERE ISNULL(is_active, 1) = 1
            GROUP BY LTRIM(RTRIM(promo_code))
          ) promo_usage ON promo_usage.promo_code = p.kode_t_promosi
          WHERE p.kode_t_promosi = @kode_t_promosi;
        `);
      if (!headerRes.recordset?.length) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }

      const payload = {
        header: headerRes.recordset[0],
        target_toko: [],
        payment_methods: [],
        rule_groups: [],
        benefits: [],
        banners: [],
      };

      const targetRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`SELECT kode_toko FROM dbo.GWEN_d_promosi_target_toko WHERE kode_t_promosi = @kode_t_promosi;`);
      payload.target_toko = targetRes.recordset?.map((row) => row.kode_toko) || [];

      const paymentRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(
          `SELECT kode_payment_method
           FROM dbo.GWEN_d_promosi_payment_method
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      payload.payment_methods = paymentRes.recordset?.map((row) => row.kode_payment_method) || [];

      const groupsRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(
          `SELECT * FROM dbo.GWEN_d_promosi_rule_group
           WHERE kode_t_promosi = @kode_t_promosi
           ORDER BY group_no;`
        );
      const itemsRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(
          `SELECT
             ri.*,
             v.nama_varian,
             v.kode_varian,
             v.barcode_varian,
             b.nama AS nama_barang,
             b.kode_barang
           FROM dbo.GWEN_d_promosi_rule_item ri
           JOIN dbo.GWEN_d_promosi_rule_group rg
             ON rg.kode_d_rule_group = ri.kode_d_rule_group
           LEFT JOIN dbo.m_barang_varian v
             ON v.kode_barang_variant COLLATE DATABASE_DEFAULT = ri.kode_barang_variant COLLATE DATABASE_DEFAULT
           LEFT JOIN dbo.m_barang b
             ON b.id_barang = v.id_barang
           WHERE rg.kode_t_promosi = @kode_t_promosi;`
        );
      payload.rule_groups =
        groupsRes.recordset?.map((group) => ({
          ...group,
          items: itemsRes.recordset?.filter((item) => item.kode_d_rule_group === group.kode_d_rule_group) || [],
        })) || [];

      const benefitRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(
          `SELECT * FROM dbo.GWEN_d_promosi_benefit
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      const bonusRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(
          `SELECT bi.*
           FROM dbo.GWEN_d_promosi_bonus_item bi
           JOIN dbo.GWEN_d_promosi_benefit b
             ON b.kode_d_benefit = bi.kode_d_benefit
           WHERE b.kode_t_promosi = @kode_t_promosi;`
        );
      payload.benefits =
        benefitRes.recordset?.map((benefit) => ({
          ...benefit,
          bonus_items: bonusRes.recordset?.filter((row) => row.kode_d_benefit === benefit.kode_d_benefit) || [],
        })) || [];

      const bannerRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(
          `SELECT * FROM dbo.GWEN_d_promosi_banner
           WHERE kode_t_promosi = @kode_t_promosi
           ORDER BY created_at DESC;`
        );
      payload.banners = bannerRes.recordset || [];

      const bundlingHeaderRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`SELECT * FROM dbo.GWEN_t_promosi_bundling WHERE kode_t_promosi = @kode_t_promosi;`);

      const bundlingItemsRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`SELECT * FROM dbo.GWEN_d_promosi_bundling_item WHERE kode_t_promosi = @kode_t_promosi ORDER BY id ASC;`);

      payload.bundling_header = bundlingHeaderRes.recordset?.[0] || null;
      payload.bundling_items = bundlingItemsRes.recordset || [];
      if (payload.bundling_header?.barcode_bundling) {
        payload.header.barcode_bundling = payload.bundling_header.barcode_bundling;
      }
      if (payload.bundling_header?.is_batal) {
        payload.header.status_approval = 3;
        payload.header.rejected_by = payload.bundling_header.canceled_by || payload.header.rejected_by;
        payload.header.rejected_at = payload.bundling_header.canceled_at || payload.header.rejected_at;
        payload.header.catatan_approval = payload.bundling_header.cancel_reason || payload.header.catatan_approval;
      }

      return reply.send(payload);
    } catch (err) {
      fastify.log.error({ err }, "Failed fetch promosi detail");
      return reply.code(500).send({ message: "Gagal memuat detail promosi" });
    }
  });

  fastify.post("/", async (request, reply) => {
    const body = request.body || {};
    const header = normalizeHeader(body);
    const validationError = validateHeader(header);
    if (validationError) return reply.code(400).send({ message: validationError });

    const paymentMethods = Array.isArray(body.payment_methods) ? body.payment_methods : [];
    if (header.payment_scope === "SELECTED" && paymentMethods.length === 0) {
      return reply.code(400).send({ message: "payment_methods wajib diisi untuk payment_scope SELECTED" });
    }

    if (header.time_from && header.time_to && !header.max_redeem_per_customer) {
      header.max_redeem_per_customer = 1;
      header.redeem_scope_per_customer = header.redeem_scope_per_customer || "PER_DAY";
    }

    const trx = new sql.Transaction(pool);
    try {
      await trx.begin();
      const kodePromosi = await generateDocCode(trx, "PRM");
      const now = new Date();

      await trx
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kodePromosi)
        .input("nama_promosi", sql.VarChar(200), header.nama_promosi)
        .input("deskripsi", sql.VarChar(255), header.deskripsi)
        .input("valid_from", sql.DateTime2, header.valid_from)
        .input("valid_to", sql.DateTime2, header.valid_to)
        .input("time_from", sql.VarChar(8), header.time_from)
        .input("time_to", sql.VarChar(8), header.time_to)
        .input("jenis_sumber", sql.VarChar(20), header.jenis_sumber)
        .input("barcode_bundling", sql.VarChar(50), header.barcode_bundling || null)
        .input("status_aktif", sql.Bit, header.status_aktif)
        .input("status_approval", sql.Int, header.status_approval)
        .input("budget_total", sql.Decimal(18, 2), header.budget_total)
        .input("max_total_item", sql.Int, header.max_total_item)
        .input("max_total_redeem_trx", sql.Int, header.max_total_redeem_trx)
        .input("redeem_mode", sql.VarChar(10), header.redeem_mode)
        .input("max_redeem_times_per_trx", sql.Int, header.max_redeem_times_per_trx)
        .input("max_redeem_per_customer", sql.Int, header.max_redeem_per_customer)
        .input("redeem_scope_per_customer", sql.VarChar(20), header.redeem_scope_per_customer)
        .input("payment_scope", sql.VarChar(10), header.payment_scope)
        .input("created_by", sql.VarChar(100), header.created_by)
        .input("created_at", sql.DateTime2, now)
        .input("updated_by", sql.VarChar(100), header.updated_by)
        .input("updated_at", sql.DateTime2, now)
        .query(
          `INSERT INTO dbo.GWEN_t_promosi (
             kode_t_promosi, nama_promosi, deskripsi, valid_from, valid_to, time_from, time_to, jenis_sumber,
             barcode_bundling, status_aktif, status_approval, budget_total, max_total_item, max_total_redeem_trx,
             redeem_mode, max_redeem_times_per_trx, max_redeem_per_customer, redeem_scope_per_customer,
             payment_scope, created_by, created_at, updated_by, updated_at
           )
           VALUES (
             @kode_t_promosi, @nama_promosi, @deskripsi, @valid_from, @valid_to, @time_from, @time_to,
             @jenis_sumber, @barcode_bundling, @status_aktif, @status_approval, @budget_total, @max_total_item, @max_total_redeem_trx,
             @redeem_mode, @max_redeem_times_per_trx, @max_redeem_per_customer, @redeem_scope_per_customer,
             @payment_scope, @created_by, @created_at, @updated_by, @updated_at
           );`
        );

      await insertChildren(trx, kodePromosi, body);
      await trx.commit();
      return reply.code(201).send({ kode_t_promosi: kodePromosi });
    } catch (err) {
      await trx.rollback();
      fastify.log.error({ err }, "Failed create promosi");
      return reply.code(500).send({ message: "Gagal membuat promosi" });
    }
  });

  fastify.put("/:id", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    const body = request.body || {};
    const header = normalizeHeader(body);
    const validationError = validateHeader(header);
    if (validationError) return reply.code(400).send({ message: validationError });

    const paymentMethods = Array.isArray(body.payment_methods) ? body.payment_methods : [];
    if (header.payment_scope === "SELECTED" && paymentMethods.length === 0) {
      return reply.code(400).send({ message: "payment_methods wajib diisi untuk payment_scope SELECTED" });
    }

    if (header.time_from && header.time_to && !header.max_redeem_per_customer) {
      header.max_redeem_per_customer = 1;
      header.redeem_scope_per_customer = header.redeem_scope_per_customer || "PER_DAY";
    }

    const trx = new sql.Transaction(pool);
    try {
      await trx.begin();

      const now = new Date();
      const updateRes = await trx
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .input("nama_promosi", sql.VarChar(200), header.nama_promosi)
        .input("deskripsi", sql.VarChar(255), header.deskripsi)
        .input("valid_from", sql.DateTime2, header.valid_from)
        .input("valid_to", sql.DateTime2, header.valid_to)
        .input("time_from", sql.VarChar(8), header.time_from)
        .input("time_to", sql.VarChar(8), header.time_to)
        .input("jenis_sumber", sql.VarChar(20), header.jenis_sumber)
        .input("barcode_bundling", sql.VarChar(50), header.barcode_bundling || null)
        .input("status_aktif", sql.Bit, header.status_aktif)
        .input("status_approval", sql.Int, header.status_approval)
        .input("reset_approval", sql.Bit, body.reset_approval ? 1 : 0)
        .input("budget_total", sql.Decimal(18, 2), header.budget_total)
        .input("max_total_item", sql.Int, header.max_total_item)
        .input("max_total_redeem_trx", sql.Int, header.max_total_redeem_trx)
        .input("redeem_mode", sql.VarChar(10), header.redeem_mode)
        .input("max_redeem_times_per_trx", sql.Int, header.max_redeem_times_per_trx)
        .input("max_redeem_per_customer", sql.Int, header.max_redeem_per_customer)
        .input("redeem_scope_per_customer", sql.VarChar(20), header.redeem_scope_per_customer)
        .input("payment_scope", sql.VarChar(10), header.payment_scope)
        .input("updated_by", sql.VarChar(100), header.updated_by)
        .input("updated_at", sql.DateTime2, now)
        .query(
          `UPDATE dbo.GWEN_t_promosi
           SET nama_promosi = @nama_promosi,
               deskripsi = @deskripsi,
               valid_from = @valid_from,
               valid_to = @valid_to,
               time_from = @time_from,
               time_to = @time_to,
               jenis_sumber = @jenis_sumber,
               barcode_bundling = @barcode_bundling,
               status_aktif = @status_aktif,
               status_approval = CASE WHEN @reset_approval = 1 THEN @status_approval ELSE status_approval END,
               approved_by = CASE WHEN @reset_approval = 1 THEN NULL ELSE approved_by END,
               approved_at = CASE WHEN @reset_approval = 1 THEN NULL ELSE approved_at END,
               rejected_by = CASE WHEN @reset_approval = 1 THEN NULL ELSE rejected_by END,
               rejected_at = CASE WHEN @reset_approval = 1 THEN NULL ELSE rejected_at END,
               catatan_approval = CASE WHEN @reset_approval = 1 THEN NULL ELSE catatan_approval END,
               budget_total = @budget_total,
               max_total_item = @max_total_item,
               max_total_redeem_trx = @max_total_redeem_trx,
               redeem_mode = @redeem_mode,
               max_redeem_times_per_trx = @max_redeem_times_per_trx,
               max_redeem_per_customer = @max_redeem_per_customer,
               redeem_scope_per_customer = @redeem_scope_per_customer,
               payment_scope = @payment_scope,
               updated_by = @updated_by,
               updated_at = @updated_at
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      if (!updateRes.rowsAffected?.[0]) {
        await trx.rollback();
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }

      await deleteChildren(trx, kode);
      await insertChildren(trx, kode, body);
      await trx.commit();
      return reply.send({ kode_t_promosi: kode });
    } catch (err) {
      const originalErr = err;
      try {
        await trx.rollback();
      } catch (rollbackErr) {
        fastify.log.error({ err: rollbackErr }, "Failed rollback update promosi");
      }
      fastify.log.error({ err: originalErr }, "Failed update promosi");
      const message =
        originalErr?.originalError?.info?.message ||
        originalErr?.originalError?.message ||
        originalErr?.message ||
        "Gagal update promosi";
      return reply.code(500).send({ message });
    }
  });

  fastify.put("/:id/time", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    const body = request.body || {};
    const timeFrom = parseTime(body.time_from);
    const timeTo = parseTime(body.time_to);
    if ((timeFrom && !timeTo) || (!timeFrom && timeTo)) {
      return reply.code(400).send({ message: "time_from dan time_to harus diisi berpasangan" });
    }
    if (timeFrom && timeTo && timeFrom > timeTo) {
      return reply.code(400).send({ message: "time_from tidak boleh lebih besar dari time_to" });
    }

    try {
      const res = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .input("time_from", sql.VarChar(8), timeFrom)
        .input("time_to", sql.VarChar(8), timeTo)
        .input("updated_by", sql.VarChar(100), String(body.updated_by || "Admin"))
        .input("updated_at", sql.DateTime2, new Date())
        .query(
          `UPDATE dbo.GWEN_t_promosi
           SET time_from = @time_from,
               time_to = @time_to,
               updated_by = @updated_by,
               updated_at = @updated_at
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      if (!res.rowsAffected?.[0]) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      return reply.send({ kode_t_promosi: kode, time_from: timeFrom, time_to: timeTo });
    } catch (err) {
      fastify.log.error({ err }, "Failed update promosi time");
      return reply.code(500).send({ message: "Gagal update jam promosi" });
    }
  });

  fastify.post("/:id/approve", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    const body = request.body || {};
    const approvedBy = String(body.approved_by || "Admin").trim();
    const now = new Date();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    try {
      const checkRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`
          SELECT TOP 1 p.status_approval, ISNULL(pb.is_batal, 0) AS is_batal
          FROM dbo.GWEN_t_promosi p
          LEFT JOIN dbo.GWEN_t_promosi_bundling pb ON pb.kode_t_promosi = p.kode_t_promosi
          WHERE p.kode_t_promosi = @kode_t_promosi;
        `);
      if (!checkRes.recordset?.length) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      if (Number(checkRes.recordset[0].status_approval) === 3 || Number(checkRes.recordset[0].is_batal) === 1) {
        return reply.code(400).send({ message: "Promo yang sudah dibatalkan tidak dapat di-approve" });
      }

      const res = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .input("approved_by", sql.VarChar(100), approvedBy)
        .input("approved_at", sql.DateTime2, now)
        .query(
          `UPDATE dbo.GWEN_t_promosi
           SET status_approval = 1,
               status_aktif = 1,
               approved_by = @approved_by,
               approved_at = @approved_at,
               rejected_by = NULL,
               rejected_at = NULL,
               catatan_approval = NULL,
               updated_by = @approved_by,
               updated_at = @approved_at
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      if (!res.rowsAffected?.[0]) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      return reply.send({ kode_t_promosi: kode, status_approval: 1, status_aktif: 1, approved_by: approvedBy });
    } catch (err) {
      fastify.log.error({ err }, "Failed approve promosi");
      return reply.code(500).send({ message: "Gagal approve promosi" });
    }
  });

  fastify.post("/:id/reject", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    const body = request.body || {};
    const rejectedBy = String(body.rejected_by || "Admin").trim();
    const note = body.catatan_approval ? String(body.catatan_approval).trim() : null;
    const now = new Date();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    try {
      const checkRes = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`
          SELECT TOP 1 p.status_approval, ISNULL(pb.is_batal, 0) AS is_batal
          FROM dbo.GWEN_t_promosi p
          LEFT JOIN dbo.GWEN_t_promosi_bundling pb ON pb.kode_t_promosi = p.kode_t_promosi
          WHERE p.kode_t_promosi = @kode_t_promosi;
        `);
      if (!checkRes.recordset?.length) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      if (Number(checkRes.recordset[0].status_approval) === 3 || Number(checkRes.recordset[0].is_batal) === 1) {
        return reply.code(400).send({ message: "Promo yang sudah dibatalkan tidak dapat di-reject" });
      }

      const res = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .input("rejected_by", sql.VarChar(100), rejectedBy)
        .input("rejected_at", sql.DateTime2, now)
        .input("catatan_approval", sql.VarChar(255), note)
        .query(
          `UPDATE dbo.GWEN_t_promosi
           SET status_approval = 2,
               status_aktif = 0,
               rejected_by = @rejected_by,
               rejected_at = @rejected_at,
               catatan_approval = @catatan_approval,
               updated_by = @rejected_by,
               updated_at = @rejected_at
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      if (!res.rowsAffected?.[0]) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      return reply.send({ kode_t_promosi: kode, status_approval: 2, status_aktif: 0, rejected_by: rejectedBy });
    } catch (err) {
      fastify.log.error({ err }, "Failed reject promosi");
      return reply.code(500).send({ message: "Gagal reject promosi" });
    }
  });

  fastify.post("/:id/cancel", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    const body = request.body || {};
    const cancelledBy = String(body.cancelled_by || body.updated_by || "Admin").trim();
    const note = body.catatan_approval || body.reason ? String(body.catatan_approval || body.reason).trim() : null;
    const now = new Date();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    try {
      const res = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .input("cancelled_by", sql.VarChar(100), cancelledBy)
        .input("cancelled_at", sql.DateTime2, now)
        .input("catatan_approval", sql.VarChar(255), note)
        .query(
          `UPDATE dbo.GWEN_t_promosi
           SET status_approval = 2,
               status_aktif = 0,
               rejected_by = @cancelled_by,
               rejected_at = @cancelled_at,
               catatan_approval = @catatan_approval,
               updated_by = @cancelled_by,
               updated_at = @cancelled_at
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      if (!res.rowsAffected?.[0]) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }

      await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .input("cancelled_by", sql.VarChar(100), cancelledBy)
        .input("cancelled_at", sql.DateTime2, now)
        .input("cancel_reason", sql.VarChar(255), note)
        .query(
          `IF EXISTS (SELECT 1 FROM dbo.GWEN_t_promosi_bundling WHERE kode_t_promosi = @kode_t_promosi)
           BEGIN
             UPDATE dbo.GWEN_t_promosi_bundling
             SET is_batal = 1,
                 canceled_by = @cancelled_by,
                 canceled_at = @cancelled_at,
                 cancel_reason = @cancel_reason,
                 updated_at = @cancelled_at
             WHERE kode_t_promosi = @kode_t_promosi;
           END
           ELSE
           BEGIN
             INSERT INTO dbo.GWEN_t_promosi_bundling
               (kode_t_promosi, barcode_bundling, is_batal, canceled_by, canceled_at, cancel_reason)
             SELECT kode_t_promosi, ISNULL(barcode_bundling, kode_t_promosi), 1, @cancelled_by, @cancelled_at, @cancel_reason
             FROM dbo.GWEN_t_promosi
             WHERE kode_t_promosi = @kode_t_promosi;
           END`
        );

      return reply.send({ kode_t_promosi: kode, status_approval: 3, status_aktif: 0, is_batal: 1, cancelled_by: cancelledBy });
    } catch (err) {
      fastify.log.error({ err }, "Failed cancel promosi");
      return reply.code(500).send({ message: "Gagal membatalkan promosi" });
    }
  });

  fastify.post("/:id/archive", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    const body = request.body || {};
    const archivedBy = String(body.archived_by || "Admin").trim();
    const note = body.archive_note ? String(body.archive_note) : null;
    const now = new Date();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    try {
      const res = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .input("archived_by", sql.VarChar(100), archivedBy)
        .input("archived_at", sql.DateTime2, now)
        .input("archive_note", sql.VarChar(255), note)
        .query(
          `UPDATE dbo.GWEN_t_promosi
           SET is_archived = 1,
               archived_by = @archived_by,
               archived_at = @archived_at,
               archive_note = @archive_note
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      if (!res.rowsAffected?.[0]) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      return reply.send({ kode_t_promosi: kode, is_archived: 1 });
    } catch (err) {
      fastify.log.error({ err }, "Failed archive promosi");
      return reply.code(500).send({ message: "Gagal archive promosi" });
    }
  });

  fastify.post("/:id/unarchive", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    try {
      const res = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(
          `UPDATE dbo.GWEN_t_promosi
           SET is_archived = 0,
               archived_by = NULL,
               archived_at = NULL,
               archive_note = NULL
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      if (!res.rowsAffected?.[0]) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      return reply.send({ kode_t_promosi: kode, is_archived: 0 });
    } catch (err) {
      fastify.log.error({ err }, "Failed unarchive promosi");
      return reply.code(500).send({ message: "Gagal unarchive promosi" });
    }
  });

  fastify.post("/:id/reactivate", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    const body = request.body || {};
    const updatedBy = String(body.updated_by || body.approved_by || "Admin").trim();
    const allowedUsers = new Set(["natalia", "yudha", "uphan"]);
    if (!allowedUsers.has(updatedBy.toLowerCase())) {
      return reply.code(403).send({ message: "Fitur ini hanya untuk username natalia, yudha, uphan" });
    }
    const now = new Date();

    try {
      const res = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .input("updated_by", sql.VarChar(100), updatedBy)
        .input("updated_at", sql.DateTime2, now)
        .input("approved_by", sql.VarChar(100), updatedBy)
        .input("approved_at", sql.DateTime2, now)
        .query(
          `UPDATE dbo.GWEN_t_promosi
           SET status_aktif = 1,
               status_approval = 1,
               approved_by = @approved_by,
               approved_at = @approved_at,
               rejected_by = NULL,
               rejected_at = NULL,
               catatan_approval = NULL,
               is_archived = 0,
               archived_by = NULL,
               archived_at = NULL,
               archive_note = NULL,
               updated_by = @updated_by,
               updated_at = @updated_at
           WHERE kode_t_promosi = @kode_t_promosi;`
        );
      if (!res.rowsAffected?.[0]) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      return reply.send({
        kode_t_promosi: kode,
        status_aktif: 1,
        status_approval: 1,
        is_archived: 0,
      });
    } catch (err) {
      fastify.log.error({ err }, "Failed reactivate promosi");
      return reply.code(500).send({ message: "Gagal mengaktifkan kembali promosi" });
    }
  });

  fastify.post("/:id/sync-to-kasir", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });

    try {
      const payload = await fetchPromoDetail(kode);
      if (!payload?.header) {
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      const kasirTargets = await getKasirTargets({ pool, sql, activeOnly: true });
      if (!kasirTargets.length) {
        return reply.code(400).send({ message: "Target kasir aktif belum dikonfigurasi" });
      }

      reply.raw.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      const sendProgress = (event) => {
        if (!reply.raw.writableEnded) reply.raw.write(`${JSON.stringify(event)}\n`);
      };
      sendProgress({ type: "start", kode_t_promosi: kode, total: kasirTargets.length });
      const results = await syncPromoPayloadToKasir({ kode, payload, kasirTargets, sendProgress });

      const hasFailure = results.some((row) => !row.ok);
      sendProgress({
        type: "complete",
        kode_t_promosi: kode,
        results,
        status: hasFailure ? "partial" : "success",
      });
      reply.raw.end();
      return reply;
    } catch (err) {
      fastify.log.error({ err }, "Failed sync promosi to kasir");
      if (reply.raw.headersSent) {
        if (!reply.raw.writableEnded) {
          reply.raw.write(`${JSON.stringify({ type: "error", message: err.message || "Gagal sync promosi ke kasir" })}\n`);
          reply.raw.end();
        }
        return reply;
      }
      return reply.code(500).send({ message: err.message || "Gagal sync promosi ke kasir" });
    }
  });

  fastify.post("/sync-all-to-kasir", async (request, reply) => {
    const body = request.body || {};
    const promoCodes = Array.isArray(body.promo_codes)
      ? [...new Set(body.promo_codes.map((item) => String(item || "").trim()).filter(Boolean))]
      : [];
    if (!promoCodes.length) return reply.code(400).send({ message: "Daftar promo kosong" });
    const syncConcurrency = Math.min(5, Math.max(1, Number(body.concurrency) || 3));

    try {
      const kasirTargets = await getKasirTargets({ pool, sql, activeOnly: true });
      if (!kasirTargets.length) {
        return reply.code(400).send({ message: "Target kasir aktif belum dikonfigurasi" });
      }

      reply.raw.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      const sendProgress = (event) => {
        if (!reply.raw.writableEnded) reply.raw.write(`${JSON.stringify(event)}\n`);
      };
      const results = [];
      sendProgress({ type: "start", total_promos: promoCodes.length, total_kasir: kasirTargets.length, concurrency: syncConcurrency });
      sendProgress({ type: "prepare_targets", total_kasir: kasirTargets.length });
      const connectedTargetPools = new Map();
      await Promise.all(kasirTargets.map(async (target, targetIndex) => {
        sendProgress({
          type: "target_connect_start",
          index: targetIndex + 1,
          total: kasirTargets.length,
          attempt: 1,
          attempts: 2,
          label: target.label,
          server: target.server,
          database: target.database_name,
        });
        try {
          const connected = await connectKasirTargetWithRetry({
            target,
            attempts: 2,
            connectionTimeout: 15000,
            poolMax: syncConcurrency,
          });
          connectedTargetPools.set(target.database_name, { pool: connected.pool });
          sendProgress({
            type: "target_connect_complete",
            index: targetIndex + 1,
            total: kasirTargets.length,
            attempt: connected.attempt,
            label: target.label,
            server: target.server,
            database: target.database_name,
            ok: true,
          });
        } catch (err) {
          const error = err?.originalError?.info?.message || err?.message || "Gagal koneksi kasir";
          connectedTargetPools.set(target.database_name, { error: new Error(error) });
          sendProgress({
            type: "target_connect_complete",
            index: targetIndex + 1,
            total: kasirTargets.length,
            attempts: 2,
            label: target.label,
            server: target.server,
            database: target.database_name,
            ok: false,
            error,
          });
        }
      }));
      const onlineTargets = kasirTargets.filter((target) => connectedTargetPools.get(target.database_name)?.pool);
      const offlineTargets = kasirTargets
        .filter((target) => connectedTargetPools.get(target.database_name)?.error)
        .map((target) => ({
          label: target.label,
          server: target.server,
          database: target.database_name,
          ok: false,
          error: connectedTargetPools.get(target.database_name)?.error?.message || "Gagal koneksi kasir",
        }));
      sendProgress({
        type: "target_check_complete",
        total_kasir: kasirTargets.length,
        online_kasir: onlineTargets.length,
        offline_kasir: offlineTargets.length,
        offline_targets: offlineTargets,
      });

      try {
        let nextPromoIndex = 0;
        let completedPromos = 0;
        const syncNextPromo = async () => {
          while (nextPromoIndex < promoCodes.length) {
            const promoIndex = nextPromoIndex++;
            const kode = promoCodes[promoIndex];
            const payload = await fetchPromoDetail(kode);
            if (!payload?.header) {
              const result = {
                kode_t_promosi: kode,
                nama_promosi: kode,
                ok: false,
                error: "Promosi tidak ditemukan",
                kasir_results: [],
              };
              results.push(result);
              completedPromos += 1;
              sendProgress({
                type: "promo_complete",
                promo_index: promoIndex + 1,
                promo_done_count: completedPromos,
                promo_total: promoCodes.length,
                ...result,
              });
              continue;
            }

            const promoMeta = {
              kode_t_promosi: kode,
              nama_promosi: payload.header.nama_promosi || payload.header.deskripsi || kode,
            };
            sendProgress({
              type: "promo_start",
              promo_index: promoIndex + 1,
              promo_total: promoCodes.length,
              total_kasir: onlineTargets.length,
              skipped_kasir: offlineTargets.length,
              ...promoMeta,
            });
            const kasirResults = onlineTargets.length
              ? await syncPromoPayloadToKasir({
                  kode,
                  payload,
                  kasirTargets: onlineTargets,
                  sendProgress,
                  promoIndex: promoIndex + 1,
                  promoTotal: promoCodes.length,
                  connectedTargetPools,
                })
              : [];
            const result = {
              ...promoMeta,
              ok: onlineTargets.length > 0 && kasirResults.every((item) => item.ok),
              skipped_kasir_results: offlineTargets,
              kasir_results: kasirResults,
            };
            results.push(result);
            completedPromos += 1;
            sendProgress({
              type: "promo_complete",
              promo_index: promoIndex + 1,
              promo_done_count: completedPromos,
              promo_total: promoCodes.length,
              ...result,
            });
          }
        };
        await Promise.all(Array.from({ length: Math.min(syncConcurrency, promoCodes.length) }, () => syncNextPromo()));
      } finally {
        await Promise.all(
          Array.from(connectedTargetPools.values())
            .map((entry) => entry.pool)
            .filter(Boolean)
            .map((targetPool) => targetPool.close().catch(() => {}))
        );
      }

      const failedPromos = results.filter((row) => !row.ok).length;
      sendProgress({
        type: "complete",
        total_promos: promoCodes.length,
        success_promos: results.length - failedPromos,
        failed_promos: failedPromos,
        results,
        status: failedPromos ? "partial" : "success",
      });
      reply.raw.end();
      return reply;
    } catch (err) {
      fastify.log.error({ err }, "Failed sync all promosi to kasir");
      if (reply.raw.headersSent) {
        if (!reply.raw.writableEnded) {
          reply.raw.write(`${JSON.stringify({ type: "error", message: err.message || "Gagal sync semua promosi ke kasir" })}\n`);
          reply.raw.end();
        }
        return reply;
      }
      return reply.code(500).send({ message: err.message || "Gagal sync semua promosi ke kasir" });
    }
  });

  fastify.delete("/:id", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });
    const trx = new sql.Transaction(pool);
    try {
      await trx.begin();
      await deleteChildren(trx, kode);
      const res = await trx
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`DELETE FROM dbo.GWEN_t_promosi WHERE kode_t_promosi = @kode_t_promosi;`);
      if (!res.rowsAffected?.[0]) {
        await trx.rollback();
        return reply.code(404).send({ message: "Promosi tidak ditemukan" });
      }
      await trx.commit();
      return reply.send({ kode_t_promosi: kode });
    } catch (err) {
      await trx.rollback().catch(() => {});
      fastify.log.error({ err }, "Failed delete promosi");
      return reply.code(500).send({ message: "Gagal menghapus promosi" });
    }
  });

  fastify.post("/:id/banners", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    const body = request.body || {};
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });
    if (!body.banner_url) return reply.code(400).send({ message: "banner_url wajib diisi" });

    try {
      const kodeBanner = generateDetailCode("PBN");
      const now = new Date();
      const createdBy = String(body.created_by || "Admin");
      await pool
        .request()
        .input("kode_d_banner", sql.VarChar(50), kodeBanner)
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .input("is_show_tv", sql.Bit, body.is_show_tv === 0 ? 0 : 1)
        .input("tv_priority", sql.Int, body.tv_priority != null ? Number(body.tv_priority) : null)
        .input("banner_type", sql.VarChar(10), String(body.banner_type || "IMAGE"))
        .input("banner_url", sql.VarChar(500), String(body.banner_url))
        .input("banner_title", sql.VarChar(120), body.banner_title ? String(body.banner_title) : null)
        .input("banner_subtitle", sql.VarChar(200), body.banner_subtitle ? String(body.banner_subtitle) : null)
        .input("banner_cta", sql.VarChar(80), body.banner_cta ? String(body.banner_cta) : null)
        .input("banner_valid_from", sql.DateTime2, parseDate(body.banner_valid_from))
        .input("banner_valid_to", sql.DateTime2, parseDate(body.banner_valid_to))
        .input("is_active", sql.Bit, body.is_active === 0 ? 0 : 1)
        .input("created_by", sql.VarChar(100), createdBy)
        .input("created_at", sql.DateTime2, now)
        .query(
          `INSERT INTO dbo.GWEN_d_promosi_banner
           (kode_d_banner, kode_t_promosi, is_show_tv, tv_priority, banner_type, banner_url,
            banner_title, banner_subtitle, banner_cta, banner_valid_from, banner_valid_to, is_active,
            created_by, created_at)
           VALUES (@kode_d_banner, @kode_t_promosi, @is_show_tv, @tv_priority, @banner_type, @banner_url,
                   @banner_title, @banner_subtitle, @banner_cta, @banner_valid_from, @banner_valid_to,
                   @is_active, @created_by, @created_at);`
        );
      return reply.code(201).send({ kode_d_banner: kodeBanner });
    } catch (err) {
      fastify.log.error({ err }, "Failed add banner promosi");
      return reply.code(500).send({ message: "Gagal menambahkan banner" });
    }
  });

  fastify.post("/:id/banner-image", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    if (!kode) return reply.code(400).send({ message: "kode promosi tidak valid" });
    if (!mediaServiceUrl && !imageS3) return reply.code(503).send({ message: "Image storage belum dikonfigurasi" });

    try {
      const file = await request.file();
      if (!file) return reply.code(400).send({ message: "File gambar wajib diunggah" });
      if (!String(file.mimetype || "").startsWith("image/")) {
        return reply.code(415).send({ message: "File harus berupa gambar" });
      }

      const promo = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query("SELECT TOP 1 kode_t_promosi FROM dbo.GWEN_t_promosi WHERE kode_t_promosi = @kode_t_promosi;");
      if (!promo.recordset?.length) return reply.code(404).send({ message: "Promosi tidak ditemukan" });

      const body = await file.toBuffer();
      let bannerUrl = "";

      if (mediaServiceUrl) {
        try {
          const fd = new FormData();
          fd.append("file", new Blob([body], { type: file.mimetype || "image/jpeg" }), file.filename || "promo.jpg");
          fd.append("category", "promotions");
          const mediaRes = await fetch(`${mediaServiceUrl}/api/v1/media/upload`, {
            method: "POST",
            headers: {
              "x-api-key": mediaServiceApiKey,
            },
            body: fd,
          });
          const resJson = await mediaRes.json();
          if (resJson.success && resJson.data?.url) {
            bannerUrl = resJson.data.url;
          } else {
            fastify.log.warn({ resJson }, "Media service response not success");
          }
        } catch (mediaErr) {
          fastify.log.warn({ mediaErr: mediaErr?.message }, "Media service upload failed, trying S3 fallback");
        }
      }

      if (!bannerUrl && imageS3) {
        const extension = String(file.filename || "").match(/\.[a-z0-9]+$/i)?.[0].toLowerCase() || ".jpg";
        const objectKey = `promo/${kode}/${crypto.randomUUID()}${extension}`;
        await imageS3.send(new PutObjectCommand({
          Bucket: imageStorage.bucket,
          Key: objectKey,
          Body: body,
          ContentType: file.mimetype,
          CacheControl: "public, max-age=31536000, immutable",
        }));

        bannerUrl = `${imageStorage.publicUrl}/${imageStorage.bucket}/${objectKey}`;
      }

      if (!bannerUrl) {
        throw new Error("Gagal mengunggah banner gambar ke penyimpanan media");
      }
      const existing = await pool
        .request()
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(`SELECT TOP 1 kode_d_banner FROM dbo.GWEN_d_promosi_banner
                WHERE kode_t_promosi = @kode_t_promosi AND ISNULL(is_active, 1) = 1
                ORDER BY created_at DESC;`);
      const bannerId = existing.recordset?.[0]?.kode_d_banner || generateDetailCode("PBN");

      if (existing.recordset?.length) {
        await pool
          .request()
          .input("kode_d_banner", sql.VarChar(50), bannerId)
          .input("kode_t_promosi", sql.VarChar(50), kode)
          .input("banner_url", sql.VarChar(500), bannerUrl)
          .input("banner_type", sql.VarChar(10), "IMAGE")
          .query(`UPDATE dbo.GWEN_d_promosi_banner
                  SET banner_url = @banner_url,
                      banner_type = @banner_type,
                      is_active = 1
                  WHERE kode_d_banner = @kode_d_banner AND kode_t_promosi = @kode_t_promosi;`);
      } else {
        const now = new Date();
        const createdBy = String(request.body?.updated_by || "Admin");
        await pool
          .request()
          .input("kode_d_banner", sql.VarChar(50), bannerId)
          .input("kode_t_promosi", sql.VarChar(50), kode)
          .input("banner_url", sql.VarChar(500), bannerUrl)
          .input("banner_type", sql.VarChar(10), "IMAGE")
          .input("created_by", sql.VarChar(100), createdBy)
          .input("created_at", sql.DateTime2, now)
          .query(`INSERT INTO dbo.GWEN_d_promosi_banner
                  (kode_d_banner, kode_t_promosi, is_show_tv, tv_priority, banner_type, banner_url,
                   is_active, created_by, created_at)
                  VALUES (@kode_d_banner, @kode_t_promosi, 0, 0, @banner_type, @banner_url,
                          1, @created_by, @created_at);`);
      }

      return reply.code(201).send({ kode_t_promosi: kode, kode_d_banner: bannerId, banner_url: bannerUrl });
    } catch (err) {
      fastify.log.error({ err }, "Failed upload banner image promosi");
      return reply.code(500).send({ message: err?.message || "Gagal upload gambar promo" });
    }
  });

  fastify.delete("/:id/banners/:bannerId", async (request, reply) => {
    const kode = String(request.params?.id || "").trim();
    const bannerId = String(request.params?.bannerId || "").trim();
    if (!kode || !bannerId) return reply.code(400).send({ message: "param tidak valid" });

    try {
      const res = await pool
        .request()
        .input("kode_d_banner", sql.VarChar(50), bannerId)
        .input("kode_t_promosi", sql.VarChar(50), kode)
        .query(
          `UPDATE dbo.GWEN_d_promosi_banner
           SET is_active = 0
           WHERE kode_d_banner = @kode_d_banner AND kode_t_promosi = @kode_t_promosi;`
        );
      if (!res.rowsAffected?.[0]) {
        return reply.code(404).send({ message: "Banner tidak ditemukan" });
      }
      return reply.send({ kode_d_banner: bannerId, is_active: 0 });
    } catch (err) {
      fastify.log.error({ err }, "Failed disable banner promosi");
      return reply.code(500).send({ message: "Gagal menonaktifkan banner" });
    }
  });
}
