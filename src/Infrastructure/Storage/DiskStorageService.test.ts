import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import logger from "#src/common/logger.js";
import { DiskStorageService } from "./DiskStorageService.js";

describe("DiskStorageService", () => {
  let publicDir: string;
  let service: DiskStorageService;

  beforeEach(() => {
    vi.spyOn(logger, "info").mockImplementation(() => {});
    vi.spyOn(logger, "err").mockImplementation(() => {});
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    publicDir = fs.mkdtempSync(path.join(os.tmpdir(), "disk-storage-"));
    service = new DiskStorageService(publicDir);
  });

  afterEach(() => {
    fs.rmSync(publicDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("writes the content under a generated name and returns its public path", async () => {
    const content = new Uint8Array([1, 2, 3]);

    const filePath = await service.saveFile(content, "png");

    expect(filePath).toMatch(/^\/uploads\/[0-9a-f-]{36}\.png$/);
    const written = fs.readFileSync(path.join(publicDir, filePath));
    expect([...written]).toEqual([1, 2, 3]);
  });

  it("creates the uploads directory when it is missing", async () => {
    expect(fs.existsSync(path.join(publicDir, "uploads"))).toBe(false);

    await service.saveFile(new Uint8Array([1]), "txt");

    expect(fs.existsSync(path.join(publicDir, "uploads"))).toBe(true);
  });

  it("gives two saves of the same content different names", async () => {
    const first = await service.saveFile(new Uint8Array([1]), "txt");
    const second = await service.saveFile(new Uint8Array([1]), "txt");

    expect(first).not.toBe(second);
  });

  it("deletes a stored file", async () => {
    const filePath = await service.saveFile(new Uint8Array([1]), "txt");

    await service.deleteFile(filePath);

    expect(fs.existsSync(path.join(publicDir, filePath))).toBe(false);
  });

  it("resolves when the file to delete is already gone", async () => {
    await expect(
      service.deleteFile("/uploads/missing.txt"),
    ).resolves.toBeUndefined();
  });

  it("rejects when the file cannot be deleted (EV-145, MET-10)", async () => {
    // A folder where a file is expected: unlink fails with something else
    // than ENOENT, as a read-only volume would
    fs.mkdirSync(path.join(publicDir, "uploads", "kept.png"), {
      recursive: true,
    });

    await expect(service.deleteFile("/uploads/kept.png")).rejects.toThrow();
    expect(fs.existsSync(path.join(publicDir, "uploads", "kept.png"))).toBe(
      true,
    );
  });

  it.each([
    "/uploads/../secret.key",
    "/uploads/../../outside.txt",
    "/secret.key",
    "/uploads",
  ])(
    "deletes nothing outside the uploads folder: %s (INF-12)",
    async (stored) => {
      const secret = path.join(publicDir, "secret.key");
      fs.writeFileSync(secret, "kept");

      await expect(service.deleteFile(stored)).resolves.toBeUndefined();

      expect(fs.existsSync(secret)).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("outside the uploads folder"),
      );
    },
  );
});
