/*
  Jalankan di database produksi yang ditunjuk DB_DATABASE, melalui SSMS/sqlcmd.
  SQL Server 2016 SP1+ (CREATE OR ALTER, FOR JSON, DATEDIFF_BIG).
  Deploy seluruh batch sebelum backend baru. Script hanya membuat/mengubah SP baca;
  tidak mengubah tabel/data, tidak memberi izin otomatis, tidak memakai SQL dinamis.
  SET NOCOUNT ON menjaga kontrak recordsets aplikasi.

  Beri EXECUTE per objek kepada user DB_USER (ganti [runtime_user]):
    GRANT EXECUTE ON OBJECT::dbo.usp_HaulingProductivitySummary TO [runtime_user];
    GRANT EXECUTE ON OBJECT::dbo.usp_HaulingProductivityLoadingRecords TO [runtime_user];
    GRANT EXECUTE ON OBJECT::dbo.usp_HaulingProductivitySlowRecords TO [runtime_user];
    GRANT EXECUTE ON OBJECT::dbo.usp_HaulingProductivityLocations TO [runtime_user];
    GRANT SELECT ON OBJECT::dbo.tabCompany TO [runtime_user]; -- dropdown company: query langsung
    GRANT EXECUTE ON OBJECT::dbo.usp_HaulingProductivityHaulingSlowRecords TO [runtime_user];
  Tidak perlu view tambahan: semua pembacaan melalui SP berparameter.
  Jangan cabut izin tabel yang masih dibutuhkan menu lain.

  Contoh baca setelah deploy, jalankan juga dengan akun runtime:
    EXEC dbo.usp_HaulingProductivitySummary @period = 'day', @locationId = NULL;
    EXEC dbo.usp_HaulingProductivityLocations;
  Pakai start/end/asOf dari recordset pertama Summary untuk seluruh SP detail.
  @offset = (page - 1) * 25; 26 baris untuk mendeteksi halaman berikutnya.
  asOf membatasi dtLoaded, bukan snapshot historis perubahan status/tonase.
*/
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

CREATE OR ALTER PROCEDURE dbo.usp_HaulingProductivitySummary
  @locationId int = NULL,
  @period varchar(6) = 'day',
  @start datetime = NULL,
  @end datetime = NULL,
  @companyId int = NULL -- NULL: semua; CompanyID truck pembawa (tabCompany)
AS
BEGIN
  SET NOCOUNT ON;
  IF @period IS NULL OR @period NOT IN ('day', 'shift1', 'shift2')
    THROW 50001, 'Periode harus day, shift1, atau shift2.', 1;
  IF @locationId <= 0
    THROW 50001, 'LocationID harus positif atau NULL.', 1;
  IF @companyId <= 0
    THROW 50001, 'CompanyID harus positif atau NULL.', 1;
  IF (@start IS NULL AND @end IS NOT NULL) OR (@start IS NOT NULL AND @end IS NULL)
    THROW 50001, 'Awal dan akhir rentang wajib diisi bersama.', 1;
  IF @start IS NOT NULL AND @end IS NOT NULL BEGIN
    IF @start >= @end OR DATEDIFF_BIG(MILLISECOND, @start, @end) > 604800000
      THROW 50001, 'Rentang waktu tidak valid. Akhir harus setelah awal dan maksimal 7 hari.', 1;
  END;

  DECLARE @asOf datetime = GETDATE();
  DECLARE @rangeStart datetime, @rangeEnd datetime;
  IF @start IS NOT NULL AND @end IS NOT NULL BEGIN
    SET @rangeStart = @start; SET @rangeEnd = @end;
  END ELSE BEGIN
    DECLARE @day datetime = CAST(CAST(@asOf AS date) AS datetime);
    DECLARE @base datetime = DATEADD(HOUR, 6, CASE WHEN DATEPART(HOUR, @asOf) < 6 THEN DATEADD(DAY, -1, @day) ELSE @day END);
    SET @rangeStart = CASE WHEN @period = 'shift2' THEN DATEADD(HOUR, 12, @base) ELSE @base END;
    SET @rangeEnd = DATEADD(HOUR, CASE WHEN @period = 'shift1' THEN 12 ELSE 24 END, @base);
  END;
  -- Materialize sekali: CTE tidak menjamin hasil disimpan untuk pemakaian berulang.
  SELECT k.LoadingLocationID AS LocationID, l.strLocationName, k.CTFinalDumpingTonnageID, k.FLfinalTonnage,
    k.ContractorCompanyID, k.EquipmentID,
    NULLIF(LTRIM(RTRIM(k.strDumpingLocationName)), '') AS destinationName,
    CASE WHEN k.dtEmpty < k.dtLoaded THEN DATEDIFF_BIG(MILLISECOND, k.dtEmpty, k.dtLoaded) / 60000.0 END AS durationMinutes,
    CASE WHEN k.CTFinalDumpingTonnageID IS NOT NULL THEN DATEDIFF_BIG(MILLISECOND, k.dtLoaded, d.dtLoaded) / 60000.0 END AS haulingMinutes
  INTO #base
  FROM dbo.tabCTFinalLoadingTonnage k
  LEFT JOIN dbo.tabCTFinalDumpingTonnage d ON d.CTFinalDumpingTonnageID = k.CTFinalDumpingTonnageID
  JOIN dbo.tabLocation l ON l.LocationID = k.LoadingLocationID
  WHERE k.dtDeletedAt IS NULL AND l.dtDeletedAt IS NULL AND l.locationTypeID IN (5, 6)
    AND k.dtLoaded >= @rangeStart AND k.dtLoaded < @rangeEnd AND k.dtLoaded <= @asOf
    AND (@locationId IS NULL OR l.LocationID = @locationId)
  OPTION (RECOMPILE);
  CREATE CLUSTERED INDEX IX_base_LocationID ON #base (LocationID);

  SELECT @rangeStart AS start, @rangeEnd AS [end], @asOf AS asOf;

  WITH agg AS (
    SELECT LocationID, strLocationName, COUNT(*) AS totalCount,
      COUNT(durationMinutes) AS validCount, AVG(durationMinutes) AS averageMinutes,
      COUNT(CTFinalDumpingTonnageID) AS arrivedCount,
      COUNT(*) - COUNT(CTFinalDumpingTonnageID) AS pendingCount,
      SUM(CAST(FLfinalTonnage AS decimal(28, 6))) / 1000.0 AS totalTonnes,
      COUNT(FLfinalTonnage) AS tonnageCount,
      COUNT(DISTINCT EquipmentID) AS truckRunning
    FROM #base
    WHERE (@companyId IS NULL OR ContractorCompanyID = @companyId)
    GROUP BY LocationID, strLocationName
  ),
  slow AS (
    SELECT b.LocationID, COUNT(*) AS slowCount
    FROM #base b JOIN agg a ON a.LocationID = b.LocationID
    WHERE (@companyId IS NULL OR b.ContractorCompanyID = @companyId)
      AND b.durationMinutes > a.averageMinutes
    GROUP BY b.LocationID
  ),
  route AS (
    SELECT LocationID, destinationName, COUNT(*) AS transactionCount,
      AVG(haulingMinutes) AS averageHaulingMinutes, COUNT(haulingMinutes) AS haulingCount,
      COUNT(CTFinalDumpingTonnageID) AS arrivedCount,
      COUNT(*) - COUNT(CTFinalDumpingTonnageID) AS pendingCount,
      COUNT(DISTINCT EquipmentID) AS truckRunning
    FROM #base
    WHERE (@companyId IS NULL OR ContractorCompanyID = @companyId)
    GROUP BY LocationID, destinationName
  ),
  slowRoute AS (
    SELECT b.LocationID, b.destinationName, COUNT(*) AS slowCount
    FROM #base b JOIN route r ON r.LocationID = b.LocationID AND ISNULL(r.destinationName, '') = ISNULL(b.destinationName, '')
    WHERE (@companyId IS NULL OR b.ContractorCompanyID = @companyId)
      AND b.haulingMinutes > r.averageHaulingMinutes
    GROUP BY b.LocationID, b.destinationName
  )
  SELECT a.LocationID, a.strLocationName, a.totalCount, a.validCount, a.averageMinutes,
    a.arrivedCount, a.pendingCount, a.totalTonnes, a.tonnageCount, a.truckRunning,
    ISNULL(s.slowCount, 0) AS slowCount,
    '[' + ISNULL(STUFF((SELECT DISTINCT ',' + CONVERT(varchar(11), b.EquipmentID)
      FROM #base b WHERE b.LocationID = a.LocationID AND b.EquipmentID IS NOT NULL
        AND (@companyId IS NULL OR b.ContractorCompanyID = @companyId)
      FOR XML PATH('')), 1, 1, ''), '') + ']' AS equipmentIdsJson,
    (SELECT r.destinationName AS name, r.transactionCount, r.averageHaulingMinutes, r.haulingCount,
       r.arrivedCount, r.pendingCount, ISNULL(sr.slowCount, 0) AS slowCount, r.truckRunning,
       JSON_QUERY('[' + ISNULL(STUFF((SELECT DISTINCT ',' + CONVERT(varchar(11), b.EquipmentID)
         FROM #base b WHERE b.LocationID = r.LocationID AND b.EquipmentID IS NOT NULL
           AND ISNULL(b.destinationName, '') = ISNULL(r.destinationName, '')
           AND (@companyId IS NULL OR b.ContractorCompanyID = @companyId)
         FOR XML PATH('')), 1, 1, ''), '') + ']') AS equipmentIds
     FROM route r LEFT JOIN slowRoute sr ON sr.LocationID = r.LocationID AND ISNULL(sr.destinationName, '') = ISNULL(r.destinationName, '')
     WHERE r.LocationID = a.LocationID
     ORDER BY r.transactionCount DESC, r.destinationName
     FOR JSON PATH, INCLUDE_NULL_VALUES) AS destinationsJson
  FROM agg a LEFT JOIN slow s ON s.LocationID = a.LocationID
  ORDER BY a.strLocationName, a.LocationID;
END;
GO

CREATE OR ALTER PROCEDURE dbo.usp_HaulingProductivityLoadingRecords
  @start datetime,
  @asOf datetime,
  @end datetime,
  @locationId int = NULL,
  @offset int = 0,
  @destination nvarchar(4000) = NULL, -- NULL: semua; string kosong: tujuan belum diisi
  @arrivalStatus varchar(7) = NULL, -- NULL: semua; arrived/pending: relasi dumping terisi/kosong
  @companyId int = NULL -- NULL: semua; CompanyID truck pembawa (tabCompany)
AS
BEGIN
  SET NOCOUNT ON;
  IF @locationId <= 0 OR @offset IS NULL OR @offset < 0 OR @offset > 249975 OR @offset % 25 <> 0
    THROW 50001, 'LocationID atau offset tidak valid.', 1;
  IF @start IS NULL OR @end IS NULL OR @asOf IS NULL
    THROW 50001, 'Waktu hasil wajib diisi.', 1;
  IF @start >= @end OR DATEDIFF_BIG(MILLISECOND, @start, @end) > 604800000
    THROW 50001, 'Akhir harus setelah awal dan rentang maksimal 7 hari.', 1;
  IF @companyId <= 0
    THROW 50001, 'CompanyID harus positif atau NULL.', 1;
  -- asOf berasal dari GETDATE() Summary; bisa di luar rentang historis/pilihan mendatang.

  IF @arrivalStatus IS NOT NULL AND (@arrivalStatus NOT IN ('arrived', 'pending') OR @locationId IS NULL)
    THROW 50001, 'Status harus arrived atau pending dan lokasi loading wajib dipilih.', 1;

  IF @destination IS NOT NULL AND @locationId IS NULL
    THROW 50001, 'Filter tujuan memerlukan lokasi loading.', 1;

  SELECT k.*, d.dtLoaded AS dumpingLoadedAt, d.dtEmpty AS dumpingEmptyAt,
    DATEDIFF_BIG(MILLISECOND, k.dtEmpty, k.dtLoaded) / 60000.0 AS loadingMinutes,
    CASE WHEN k.CTFinalDumpingTonnageID IS NOT NULL THEN DATEDIFF_BIG(MILLISECOND, k.dtLoaded, d.dtLoaded) / 60000.0 END AS haulingMinutes
  FROM dbo.tabCTFinalLoadingTonnage k
  LEFT JOIN dbo.tabCTFinalDumpingTonnage d ON d.CTFinalDumpingTonnageID = k.CTFinalDumpingTonnageID
  WHERE k.dtDeletedAt IS NULL
    AND k.dtLoaded >= @start AND k.dtLoaded < @end AND k.dtLoaded <= @asOf
    AND EXISTS (SELECT 1 FROM dbo.tabLocation l WHERE l.LocationID = k.LoadingLocationID
      AND l.locationTypeID IN (5, 6) AND l.dtDeletedAt IS NULL)
    AND (@locationId IS NULL OR k.LoadingLocationID = @locationId)
    AND (@companyId IS NULL OR k.ContractorCompanyID = @companyId)
    AND (@arrivalStatus IS NULL
      OR (@arrivalStatus = 'arrived' AND k.CTFinalDumpingTonnageID IS NOT NULL)
      OR (@arrivalStatus = 'pending' AND k.CTFinalDumpingTonnageID IS NULL))
    AND (@destination IS NULL
      OR NULLIF(LTRIM(RTRIM(k.strDumpingLocationName)), '') = NULLIF(LTRIM(RTRIM(@destination)), '')
      OR (NULLIF(LTRIM(RTRIM(@destination)), '') IS NULL AND NULLIF(LTRIM(RTRIM(k.strDumpingLocationName)), '') IS NULL))
  ORDER BY k.dtLoaded DESC, k.CTFinalLoadingTonnageID DESC
  OFFSET @offset ROWS FETCH NEXT 26 ROWS ONLY
  OPTION (RECOMPILE);
END;
GO

CREATE OR ALTER PROCEDURE dbo.usp_HaulingProductivitySlowRecords
  @start datetime,
  @asOf datetime,
  @end datetime,
  @locationId int = NULL,
  @offset int = 0,
  @companyId int = NULL -- NULL: semua; CompanyID truck pembawa (tabCompany)
AS
BEGIN
  SET NOCOUNT ON;
  IF @locationId <= 0 OR @offset IS NULL OR @offset < 0 OR @offset > 249975 OR @offset % 25 <> 0
    THROW 50001, 'LocationID atau offset tidak valid.', 1;
  IF @start IS NULL OR @end IS NULL OR @asOf IS NULL
    THROW 50001, 'Waktu hasil wajib diisi.', 1;
  IF @start >= @end OR DATEDIFF_BIG(MILLISECOND, @start, @end) > 604800000
    THROW 50001, 'Akhir harus setelah awal dan rentang maksimal 7 hari.', 1;
  IF @companyId <= 0
    THROW 50001, 'CompanyID harus positif atau NULL.', 1;
  -- asOf berasal dari GETDATE() Summary; bisa di luar rentang historis/pilihan mendatang.

  SELECT k.CTFinalLoadingTonnageID, k.CoalDeliveryNumber, k.EquipmentID, k.dtEmpty, k.dtLoaded,
    d.dtLoaded AS dumpingLoadedAt, d.dtEmpty AS dumpingEmptyAt,
    k.LoadingLocationID, k.strStockPileName, k.strEquipmentName, k.strContractorName, k.strDumpingLocationName,
    DATEDIFF_BIG(MILLISECOND, k.dtEmpty, k.dtLoaded) / 60000.0 AS durationMinutes,
    CASE WHEN k.CTFinalDumpingTonnageID IS NOT NULL THEN DATEDIFF_BIG(MILLISECOND, k.dtLoaded, d.dtLoaded) / 60000.0 END AS haulingMinutes
  INTO #valid
  FROM dbo.tabCTFinalLoadingTonnage k
  LEFT JOIN dbo.tabCTFinalDumpingTonnage d ON d.CTFinalDumpingTonnageID = k.CTFinalDumpingTonnageID
  JOIN dbo.tabLocation l ON l.LocationID = k.LoadingLocationID
  WHERE k.dtDeletedAt IS NULL AND l.dtDeletedAt IS NULL AND l.locationTypeID IN (5, 6)
    AND k.dtLoaded >= @start AND k.dtLoaded < @end AND k.dtLoaded <= @asOf
    AND k.dtEmpty < k.dtLoaded
    AND (@locationId IS NULL OR l.LocationID = @locationId)
    AND (@companyId IS NULL OR k.ContractorCompanyID = @companyId)
  OPTION (RECOMPILE);
  CREATE CLUSTERED INDEX IX_valid_LoadingLocationID ON #valid (LoadingLocationID);

  WITH locAvg AS (
    SELECT LoadingLocationID, AVG(durationMinutes) AS avgMinutes
    FROM #valid GROUP BY LoadingLocationID
  )
  SELECT v.CTFinalLoadingTonnageID, v.CoalDeliveryNumber, v.EquipmentID, v.dtEmpty, v.dtLoaded,
    v.dumpingLoadedAt, v.dumpingEmptyAt,
    v.LoadingLocationID, v.strStockPileName, v.strEquipmentName, v.strContractorName, v.strDumpingLocationName, v.durationMinutes, v.haulingMinutes,
    a.avgMinutes, COUNT(*) OVER () AS totalCount
  FROM #valid v
  JOIN locAvg a ON a.LoadingLocationID = v.LoadingLocationID
  WHERE v.durationMinutes > a.avgMinutes
  ORDER BY v.durationMinutes DESC, v.dtLoaded DESC, v.CTFinalLoadingTonnageID DESC
  OFFSET @offset ROWS FETCH NEXT 26 ROWS ONLY;
END;
GO

CREATE OR ALTER PROCEDURE dbo.usp_HaulingProductivityHaulingSlowRecords
  @start datetime,
  @asOf datetime,
  @end datetime,
  @locationId int,
  @destination nvarchar(4000),
  @offset int = 0,
  @companyId int = NULL -- NULL: semua; CompanyID truck pembawa (tabCompany)
AS
BEGIN
  SET NOCOUNT ON;
  IF @locationId <= 0 OR @offset IS NULL OR @offset < 0 OR @offset > 249975 OR @offset % 25 <> 0
    THROW 50001, 'LocationID atau offset tidak valid.', 1;
  IF @start IS NULL OR @end IS NULL OR @asOf IS NULL
    THROW 50001, 'Waktu hasil wajib diisi.', 1;
  IF @start >= @end OR DATEDIFF_BIG(MILLISECOND, @start, @end) > 604800000
    THROW 50001, 'Akhir harus setelah awal dan rentang maksimal 7 hari.', 1;
  IF @destination IS NULL OR LEN(@destination) > 4000
    THROW 50001, 'Tujuan wajib diisi dan maksimal 4000 karakter.', 1;
  IF @companyId <= 0
    THROW 50001, 'CompanyID harus positif atau NULL.', 1;
  -- Rata-rata rute dihitung dari SK yang sudah sampai pada rentang dan tujuan yang sama.

  SELECT k.CTFinalLoadingTonnageID, k.CoalDeliveryNumber, k.EquipmentID, k.dtEmpty, k.dtLoaded,
    d.dtLoaded AS dumpingLoadedAt, d.dtEmpty AS dumpingEmptyAt,
    k.LoadingLocationID, k.strStockPileName, k.strEquipmentName, k.strContractorName, k.strDumpingLocationName,
    DATEDIFF_BIG(MILLISECOND, k.dtEmpty, k.dtLoaded) / 60000.0 AS loadingMinutes,
    DATEDIFF_BIG(MILLISECOND, k.dtLoaded, d.dtLoaded) / 60000.0 AS haulingMinutes
  INTO #route
  FROM dbo.tabCTFinalLoadingTonnage k
  JOIN dbo.tabCTFinalDumpingTonnage d ON d.CTFinalDumpingTonnageID = k.CTFinalDumpingTonnageID
  JOIN dbo.tabLocation l ON l.LocationID = k.LoadingLocationID
  WHERE k.dtDeletedAt IS NULL AND l.dtDeletedAt IS NULL AND l.locationTypeID IN (5, 6)
    AND k.dtLoaded >= @start AND k.dtLoaded < @end AND k.dtLoaded <= @asOf
    AND l.LocationID = @locationId
    AND ISNULL(NULLIF(LTRIM(RTRIM(k.strDumpingLocationName)), ''), '') = ISNULL(NULLIF(LTRIM(RTRIM(@destination)), ''), '')
    AND (@companyId IS NULL OR k.ContractorCompanyID = @companyId)
  OPTION (RECOMPILE);
  CREATE CLUSTERED INDEX IX_route_LoadingLocationID ON #route (LoadingLocationID);

  WITH routeAvg AS (
    SELECT LoadingLocationID, AVG(haulingMinutes) AS avgMinutes
    FROM #route GROUP BY LoadingLocationID
  )
  SELECT v.CTFinalLoadingTonnageID, v.CoalDeliveryNumber, v.EquipmentID, v.dtEmpty, v.dtLoaded,
    v.dumpingLoadedAt, v.dumpingEmptyAt,
    v.LoadingLocationID, v.strStockPileName, v.strEquipmentName, v.strContractorName, v.strDumpingLocationName,
    v.loadingMinutes, v.haulingMinutes, a.avgMinutes, COUNT(*) OVER () AS totalCount
  FROM #route v
  JOIN routeAvg a ON a.LoadingLocationID = v.LoadingLocationID
  WHERE v.haulingMinutes > a.avgMinutes
  ORDER BY v.haulingMinutes DESC, v.dtLoaded DESC, v.CTFinalLoadingTonnageID DESC
  OFFSET @offset ROWS FETCH NEXT 26 ROWS ONLY;
END;
GO

CREATE OR ALTER PROCEDURE dbo.usp_HaulingProductivityLocations
AS
BEGIN
  SET NOCOUNT ON;
  SELECT LocationID, strLocationName FROM dbo.tabLocation
  WHERE locationTypeID IN (5, 6) AND dtDeletedAt IS NULL
  ORDER BY strLocationName, LocationID;
END;
GO
