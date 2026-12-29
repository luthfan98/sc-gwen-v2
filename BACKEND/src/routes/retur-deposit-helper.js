import sql from "mssql";

/**
 * Sync deposit ledger & master balance when retur items are canceled (or header marked Batal).
 * Must be called inside an open SQL transaction (`tx`).
 */
export async function syncCanceledReturDeposit(
  tx,
  {
    kodeRetur,
    kodeSupplier,
    namaSupplier,
    nextTotalNominal,
    actor = "Admin",
    tglMutasi = new Date(),
    reason = "",
    keterangan = "",
  }
) {
  const cleanKode = String(kodeRetur || "").trim();
  const cleanSupplier = String(kodeSupplier || "").trim();
  if (!cleanKode || !cleanSupplier) {
    return { deducted: 0, skipped: true };
  }

  const ledgerAggRes = await new sql.Request(tx)
    .input("kode_ref", sql.VarChar(255), cleanKode)
    .query(`
      SELECT
        ISNULL(SUM(CASE WHEN tipe_mutasi = 'MASUK' AND kode_mutasi NOT LIKE 'MUT.DEP.ADJ.%' THEN nominal ELSE 0 END), 0) AS total_masuk,
        ISNULL(SUM(CASE WHEN tipe_mutasi = 'KELUAR' AND kode_mutasi LIKE 'MUT.DEP.BATAL.%' THEN nominal ELSE 0 END), 0) AS total_batal_keluar
      FROM dbo.GWEN_t_supplier_deposit_ledger WITH (UPDLOCK, HOLDLOCK)
      WHERE kode_ref = @kode_ref;
    `);

  const agg = ledgerAggRes.recordset?.[0] || {};
  const netDeposited = Number((Number(agg.total_masuk || 0) - Number(agg.total_batal_keluar || 0)).toFixed(2));
  const targetNominal = Number(Math.max(0, Number(nextTotalNominal || 0)).toFixed(2));
  const excess = Number((netDeposited - targetNominal).toFixed(2));

  if (netDeposited <= 0 || excess <= 0) {
    return { deducted: 0, skipped: true };
  }

  const suppRes = await new sql.Request(tx)
    .input("kode_supplier", sql.VarChar(255), cleanSupplier)
    .query(`
      SELECT kode_supplier, nama_supplier, ISNULL(saldo_deposit, 0) AS saldo_deposit
      FROM dbo.GWEN_m_supplier_deposit WITH (UPDLOCK, ROWLOCK)
      WHERE kode_supplier = @kode_supplier;
    `);

  const saldoAwal = Number(suppRes.recordset?.[0]?.saldo_deposit || 0);
  const resolvedNama = String(suppRes.recordset?.[0]?.nama_supplier || namaSupplier || cleanSupplier).trim();
  const saldoAkhir = Number((saldoAwal - excess).toFixed(2));
  const now = new Date();
  const mutasiDate = tglMutasi ? new Date(tglMutasi) : now;
  const rand = String(Math.floor(Math.random() * 1000)).padStart(3, "0");
  const kodeMutasi = `MUT.DEP.BATAL.${cleanKode}.${Date.now().toString().slice(-6)}${rand}`.slice(0, 100);
  const cleanActor = String(actor || "Admin").trim() || "Admin";
  const reasonSuffix = reason ? ` (${String(reason).trim()})` : "";
  const defaultKet =
    targetNominal === 0
      ? `Pembatalan Retur Pembelian ${cleanKode}${reasonSuffix}`
      : `Pembatalan Sebagian Item Retur ${cleanKode} (Sisa aktif Rp ${targetNominal.toLocaleString("id-ID")})${reasonSuffix}`;
  const finalKet = String(keterangan || defaultKet).slice(0, 500);

  await new sql.Request(tx)
    .input("kode_mutasi", sql.VarChar(100), kodeMutasi)
    .input("tgl_mutasi", sql.DateTime, mutasiDate)
    .input("kode_supplier", sql.VarChar(255), cleanSupplier)
    .input("nama_supplier", sql.NVarChar(255), resolvedNama)
    .input("tipe_mutasi", sql.VarChar(50), "KELUAR")
    .input("kode_ref", sql.VarChar(255), cleanKode)
    .input("saldo_awal", sql.Decimal(20, 2), saldoAwal)
    .input("nominal", sql.Decimal(20, 2), excess)
    .input("saldo_akhir", sql.Decimal(20, 2), saldoAkhir)
    .input("keterangan", sql.NVarChar(500), finalKet)
    .input("created_by", sql.VarChar(255), cleanActor)
    .input("created_at", sql.DateTime, now)
    .query(`
      INSERT INTO dbo.GWEN_t_supplier_deposit_ledger (
        kode_mutasi, tgl_mutasi, kode_supplier, nama_supplier, tipe_mutasi, kode_ref,
        saldo_awal, nominal, saldo_akhir, keterangan, created_by, created_at
      ) VALUES (
        @kode_mutasi, @tgl_mutasi, @kode_supplier, @nama_supplier, @tipe_mutasi, @kode_ref,
        @saldo_awal, @nominal, @saldo_akhir, @keterangan, @created_by, @created_at
      );
    `);

  if (suppRes.recordset?.length > 0) {
    await new sql.Request(tx)
      .input("kode_supplier", sql.VarChar(255), cleanSupplier)
      .input("saldo_deposit", sql.Decimal(20, 2), saldoAkhir)
      .input("updated_by", sql.VarChar(255), cleanActor)
      .query(`
        UPDATE dbo.GWEN_m_supplier_deposit
        SET saldo_deposit = @saldo_deposit,
            updated_at = GETDATE(),
            updated_by = @updated_by
        WHERE kode_supplier = @kode_supplier;
      `);
  } else {
    await new sql.Request(tx)
      .input("kode_supplier", sql.VarChar(255), cleanSupplier)
      .input("nama_supplier", sql.NVarChar(255), resolvedNama)
      .input("saldo_deposit", sql.Decimal(20, 2), saldoAkhir)
      .input("updated_by", sql.VarChar(255), cleanActor)
      .query(`
        INSERT INTO dbo.GWEN_m_supplier_deposit (
          kode_supplier, nama_supplier, saldo_deposit, updated_at, updated_by
        ) VALUES (
          @kode_supplier, @nama_supplier, @saldo_deposit, GETDATE(), @updated_by
        );
      `);
  }

  return {
    deducted: excess,
    saldo_awal: saldoAwal,
    saldo_akhir: saldoAkhir,
    kode_mutasi: kodeMutasi,
    skipped: false,
  };
}
