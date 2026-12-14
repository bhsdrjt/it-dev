import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Post, Put, Query, UploadedFile, UseGuards, UseInterceptors, ServiceUnavailableException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtGuard, RequirePermissions } from './auth';
import { biostarService, BiostarUserFilter, BiostarUserPage, BiostarUserSort, ImportJob, planUserIds, userCsv } from './biostar';
import { object, queryInteger, text } from './validation';

@Controller('biostar/imports')
@UseGuards(JwtGuard)
@RequirePermissions('biostar.import')
export class BiostarImportController {
  @Get('connection')
  async connection(): Promise<{ ok: boolean; target: string; message: string }> {
    const target = process.env.BIOSTAR_DB_SERVER || '(belum dikonfigurasi)';
    if (!process.env.BIOSTAR_DB_SERVER || !process.env.BIOSTAR_DB_DATABASE || !process.env.BIOSTAR_DB_USER || !process.env.BIOSTAR_DB_PASSWORD) {
      return { ok: false, target, message: 'BIOSTAR_DB_* belum diisi di .env.' };
    }
    try {
      const pool = await biostarService.checkConnection();
      await pool.request().query('SELECT 1 AS ok');
      return { ok: true, target, message: 'Koneksi ke database BioStar terhubung.' };
    } catch (error) {
      return { ok: false, target, message: error instanceof Error ? error.message : 'Koneksi gagal.' };
    }
  }

  @Post()
  @UseInterceptors(FileInterceptor('zip'))
  async upload(@UploadedFile() zip: unknown, @Body() body: unknown): Promise<{ jobId: string; status: string; target: string }> {
    const file = zip as { buffer?: Buffer; mimetype?: string; originalname?: string; size?: number } | undefined;
    if (!file || !file.buffer) throw new BadRequestException('ZIP wajib diunggah.');
    if (file.mimetype !== 'application/zip' && file.mimetype !== 'application/x-zip-compressed' && !String(file.originalname ?? '').toLowerCase().endsWith('.zip')) {
      throw new BadRequestException('Berkas harus ZIP.');
    }
    if (typeof file.size !== 'number' || file.size > 100 * 1024 * 1024) throw new BadRequestException('ZIP melebihi batas upload 100 MB.');
    const data = object(body ?? {});
    const packageId = text(data.packageId, 'Package ID');
    if (!process.env.BIOSTAR_DB_SERVER) throw new ServiceUnavailableException('Target BioStar belum dikonfigurasi backend (BIOSTAR_DB_SERVER).');
    const job = biostarService.createJob(packageId, process.env.BIOSTAR_DB_SERVER!);
    try {
      await biostarService.parsePackage(job.id, file.buffer);
    } catch (error) {
      biostarService.cancel(job.id).catch(() => undefined);
      throw error;
    }
    return { jobId: job.id, status: job.status, target: job.target };
  }

  @Get()
  list(): ImportJob[] {
    return biostarService.listJobs();
  }

  @Get(':id')
  get(@Param('id') id: string): ImportJob {
    return biostarService.getJob(id);
  }

  @Get(':id/preview')
  preview(@Param('id') id: string, @Query('revision') revision?: unknown): ImportJob {
    const job = biostarService.getJob(id);
    if (revision !== undefined) {
      const rev = Number(revision);
      if (!Number.isFinite(rev) || rev < 0) throw new BadRequestException('Revisi harus angka non-negatif.');
      if (!job.preview || job.preview.revision !== rev) throw new BadRequestException('Revisi preview tidak tersedia.');
    }
    return job;
  }

  @Get(':id/detail')
  detail(@Param('id') id: string): { fingerprints: unknown[]; cards: unknown[]; relations: unknown[] } {
    const job = biostarService.getJob(id);
    if (!job.parsed) throw new BadRequestException('Data paket belum tersedia.');
    return {
      fingerprints: job.parsed.fingerprints.map(f => ({
        sourceUsrUid: f.sourceUsrUid, fngpIdx: f.fngpIdx, dur: f.dur,
        tml0: f.tml0 ? f.tml0.toString('base64') : null, tml1: f.tml1 ? f.tml1.toString('base64') : null,
        chs: f.chs, lstmod: f.lstmod,
      })),
      cards: job.parsed.cards,
      relations: job.parsed.relations,
    };
  }

  @Post(':id/confirm')
  async confirm(@Param('id') id: string, @Body() body: unknown): Promise<ImportJob> {
    const data = object(body);
    const revision = data.revision;
    if (typeof revision !== 'number' || !Number.isFinite(revision) || revision < 0) throw new BadRequestException('Revisi wajib diisi.');
    if (data.confirmMerge !== undefined && typeof data.confirmMerge !== 'boolean') throw new BadRequestException('confirmMerge harus boolean.');
    if (data.confirmFingerprintConflicts !== undefined && typeof data.confirmFingerprintConflicts !== 'boolean') throw new BadRequestException('confirmFingerprintConflicts harus boolean.');
    const excluded = data.excluded ?? [];
    if (!Array.isArray(excluded) || excluded.length > 100000 || excluded.some(value => typeof value !== 'string' || !value || value.length > 200)) {
      throw new BadRequestException('excluded harus array ID user (string) maksimal 100000.');
    }
    return biostarService.confirm(id, revision, data.confirmMerge === true, data.confirmFingerprintConflicts === true, excluded as string[]);
  }

  @Post(':id/cancel')
  async cancel(@Param('id') id: string): Promise<ImportJob> {
    return biostarService.cancel(id);
  }

  @Post(':id/start')
  async start(@Param('id') id: string): Promise<void> {
    return biostarService.startImport(id);
  }

  @Get(':id/report')
  report(@Param('id') id: string): ImportJob {
    return biostarService.getReport(id);
  }
}

@Controller('biostar/users')
@UseGuards(JwtGuard)
@RequirePermissions('biostar.users.view')
export class BiostarUsersController {
  @Get('departments')
  departments(): Promise<string[]> {
    return biostarService.departments();
  }

  @Get('export')
  async export(@Query('department') department?: unknown, @Query('search') search?: unknown, @Query('createdFrom') createdFrom?: unknown, @Query('createdTo') createdTo?: unknown, @Query('sort') sort?: unknown, @Query('direction') direction?: unknown): Promise<{ csv: string; filename: string; truncated: boolean }> {
    const filters = this.filters({ department, search, createdFrom, createdTo, sort, direction });
    const { rows, truncated } = await biostarService.credentialExport({ ...filters, sort: sort as BiostarUserSort | undefined, direction: direction as 'asc' | 'desc' | undefined });
    const stamp = new Date().toISOString().slice(0, 10);
    return { csv: userCsv(rows), filename: `user-biostar-${stamp}.csv`, truncated };
  }

  @Get()
  page(@Query('department') department?: unknown, @Query('search') search?: unknown, @Query('createdFrom') createdFrom?: unknown, @Query('createdTo') createdTo?: unknown, @Query('page') page?: unknown, @Query('pageSize') pageSize?: unknown, @Query('sort') sort?: unknown, @Query('direction') direction?: unknown): Promise<BiostarUserPage> {
    const filters = this.filters({ department, search, createdFrom, createdTo, sort, direction });
    const currentPage = page === undefined ? 1 : queryInteger(page, 'page');
    const size = pageSize === undefined ? 50 : queryInteger(pageSize, 'pageSize');
    if (currentPage < 1 || currentPage > 10000) throw new BadRequestException('page harus 1–10000.');
    if (size < 10 || size > 250) throw new BadRequestException('pageSize harus 10–250.');
    return biostarService.credentialPage({ ...filters, page: currentPage, pageSize: size, sort: sort as BiostarUserSort | undefined, direction: direction as 'asc' | 'desc' | undefined });
  }

  // Validasi filter dipakai bersama oleh daftar dan ekspor.
  private filters(query: { department: unknown; search: unknown; createdFrom: unknown; createdTo: unknown; sort: unknown; direction: unknown }): BiostarUserFilter {
    const optional = (value: unknown, name: string, max: number) => {
      if (value === undefined || value === '') return undefined;
      if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new BadRequestException(`${name} maksimal ${max} karakter tanpa karakter kontrol.`);
      return value;
    };
    const date = (value: unknown, name: string) => {
      if (value === undefined || value === '') return undefined;
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new BadRequestException(`${name} harus tanggal valid YYYY-MM-DD.`);
      return value;
    };
    const createdFrom = date(query.createdFrom, 'createdFrom');
    const createdTo = date(query.createdTo, 'createdTo');
    if (createdFrom && createdTo && createdTo < createdFrom) throw new BadRequestException('createdTo tidak boleh sebelum createdFrom.');
    const sorts = ['name', 'department', 'createdAt', 'fingerprint', 'csn'] as const;
    if (query.sort !== undefined && !sorts.includes(query.sort as (typeof sorts)[number])) throw new BadRequestException(`sort harus ${sorts.join(', ')}.`);
    if (query.direction !== undefined && query.direction !== 'asc' && query.direction !== 'desc') throw new BadRequestException('direction harus asc atau desc.');
    return {
      department: optional(query.department, 'department', 512)?.trim() || undefined,
      search: optional(query.search, 'search', 255)?.trim() || undefined,
      createdFrom, createdTo,
    };
  }
}
