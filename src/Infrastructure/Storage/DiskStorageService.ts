import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import logger from "#src/common/logger.js";
import type { IStorageService } from "#src/Domain/Core/Service/IStorageService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const UPLOADS_ROUTE = "/uploads";

export class DiskStorageService implements IStorageService {
  /**
   * @param publicDir directory that holds the `uploads` folder; stored paths
   * such as `/uploads/<name>` are resolved against it.
   */
  public constructor(
    private readonly publicDir: string = path.join(__dirname, "../../public"),
  ) {}

  public async saveFile(
    content: Uint8Array,
    extension: string,
  ): Promise<string> {
    const fileName = `${randomUUID()}.${extension}`;
    const uploadsDir = path.join(this.publicDir, UPLOADS_ROUTE);
    await fs.promises.mkdir(uploadsDir, { recursive: true });
    // "wx" refuses to overwrite an existing file
    await fs.promises.writeFile(path.join(uploadsDir, fileName), content, {
      flag: "wx",
    });
    return `${UPLOADS_ROUTE}/${fileName}`;
  }

  /**
   * Deletes a stored file. A file already gone is not an error; any other
   * failure rejects, so that nothing records a deletion that did not happen
   * (EV-145, MET-10). A path that leads out of the uploads folder deletes
   * nothing (INF-12): it comes from the database.
   */
  public async deleteFile(filePath: string): Promise<void> {
    const uploadsDir = path.resolve(path.join(this.publicDir, UPLOADS_ROUTE));
    // join folds the ".." segments; what leaves the uploads folder stays
    const absolutePath = path.resolve(path.join(this.publicDir, filePath));
    if (!absolutePath.startsWith(uploadsDir + path.sep)) {
      logger.warn(`Not deleted, outside the uploads folder: ${filePath}`);
      return;
    }
    try {
      await fs.promises.unlink(absolutePath);
      logger.info(`Deleted stored file ${filePath}`);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        logger.warn(`Stored file already gone: ${filePath}`);
        return;
      }
      throw error;
    }
  }
}

export const DiskStorageServiceInstance = new DiskStorageService();
