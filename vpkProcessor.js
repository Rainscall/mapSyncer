import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as pathModule from 'path';

/**
 * 从 Buffer 中指定偏移量开始读取一个以 null 结尾的字符串 (C-style string)。
 * @param {Buffer} buffer - 从中读取的 Buffer。
 * @param {number} offset - 开始读取的偏移量。
 * @returns {{str: string, length: number}} 返回包含读取到的字符串和其字节长度（包含末尾的 null）的对象。
 */
function readNullTerminatedString(buffer, offset) {
    const nullByteIndex = buffer.indexOf(0, offset);
    if (nullByteIndex === -1) {
        throw new Error('Could not find null terminator in string.');
    }
    const str = buffer.toString('utf8', offset, nullByteIndex);
    return {
        str,
        length: Buffer.byteLength(str, 'utf8') + 1, // 修正：使用 byteLength 确保多字节字符计算正确
    };
}

/**
 * 按 VPK 的逻辑完整路径生成去重 key。
 * 这里的“同名”指 VPK 内部的完整相对路径相同：path + filename + ext。
 * @param {{ext: string, path: string, filename: string}} entry
 * @returns {string}
 */
function getVpkEntryKey(entry) {
    return `${entry.path}\0${entry.filename}\0${entry.ext}`;
}

/**
 * 以支持 backpressure 的方式写入 Buffer。
 * @param {fs.WriteStream} stream
 * @param {Buffer} buffer
 * @returns {Promise<void>}
 */
function writeBuffer(stream, buffer) {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            stream.off('error', onError);
            stream.off('drain', onDrain);
        };

        const onError = (err) => {
            cleanup();
            reject(err);
        };

        const onDrain = () => {
            cleanup();
            resolve();
        };

        stream.once('error', onError);

        if (stream.write(buffer)) {
            cleanup();
            resolve();
        } else {
            stream.once('drain', onDrain);
        }
    });
}

/**
 * 将输入文件中的指定字节范围流式写入到输出流，不会把文件内容整体读入内存。
 * @param {string} inputFilePath
 * @param {number} start
 * @param {number} length
 * @param {fs.WriteStream} outputFileStream
 * @returns {Promise<void>}
 */
async function streamFileRangeToOutput(inputFilePath, start, length, outputFileStream) {
    if (length === 0) return;

    const readStream = fs.createReadStream(inputFilePath, {
        start,
        end: start + length - 1,
    });

    for await (const chunk of readStream) {
        await writeBuffer(outputFileStream, chunk);
    }
}

/**
 * 读取并解析单文件 VPK v1 的目录树。
 *
 * 注意：
 * 这里只支持 archiveIndex 为 0x7fff 的单文件 VPK。
 * 不支持 _dir.vpk + _000.vpk 这种分卷 VPK。
 *
 * @param {string} inputFilePath
 * @returns {Promise<Array<{
 *   sourceFilePath: string,
 *   originalDataOffset: number,
 *   ext: string,
 *   path: string,
 *   filename: string,
 *   crc: number,
 *   preloadBytes: number,
 *   preloadData: Buffer,
 *   archiveIndex: number,
 *   entryOffset: number,
 *   entryLength: number,
 * }>>}
 */
async function readVpkV1Entries(inputFilePath) {
    let inputFile;

    try {
        inputFile = await fsp.open(inputFilePath, 'r');

        const headerBuffer = Buffer.alloc(12);
        const { bytesRead } = await inputFile.read(headerBuffer, 0, 12, 0);

        if (bytesRead !== 12) {
            throw new Error(`Invalid VPK header: ${inputFilePath}`);
        }

        const signature = headerBuffer.readUInt32LE(0);
        const version = headerBuffer.readUInt32LE(4);
        const treeSize = headerBuffer.readUInt32LE(8);

        if (signature !== 0x55aa1234 || version !== 1) {
            throw new Error(
                `Invalid or unsupported VPK file format: ${inputFilePath}. Only VPK v1 is supported.`
            );
        }

        const originalTreeOffset = 12;
        const originalDataOffset = originalTreeOffset + treeSize;

        const treeBuffer = Buffer.alloc(treeSize);
        const treeReadResult = await inputFile.read(
            treeBuffer,
            0,
            treeSize,
            originalTreeOffset,
        );

        if (treeReadResult.bytesRead !== treeSize) {
            throw new Error(`Could not read full VPK directory tree: ${inputFilePath}`);
        }

        const entries = [];
        let treeParseOffset = 0;

        while (treeParseOffset < treeSize) {
            const { str: ext, length: extLen } = readNullTerminatedString(
                treeBuffer,
                treeParseOffset,
            );
            treeParseOffset += extLen;

            if (ext.length === 0) break;

            while (treeParseOffset < treeSize) {
                const { str: path, length: pathLen } = readNullTerminatedString(
                    treeBuffer,
                    treeParseOffset,
                );
                treeParseOffset += pathLen;

                if (path.length === 0) break;

                while (treeParseOffset < treeSize) {
                    const { str: filename, length: fileLen } = readNullTerminatedString(
                        treeBuffer,
                        treeParseOffset,
                    );
                    treeParseOffset += fileLen;

                    if (filename.length === 0) break;

                    if (treeParseOffset + 18 > treeSize) {
                        throw new Error(`Corrupted VPK directory entry: ${inputFilePath}`);
                    }

                    const entryDataBuffer = treeBuffer.subarray(
                        treeParseOffset,
                        treeParseOffset + 18,
                    );
                    treeParseOffset += 18;

                    const crc = entryDataBuffer.readUInt32LE(0);
                    const preloadBytes = entryDataBuffer.readUInt16LE(4);
                    const archiveIndex = entryDataBuffer.readUInt16LE(6);
                    const entryOffset = entryDataBuffer.readUInt32LE(8);
                    const entryLength = entryDataBuffer.readUInt32LE(12);
                    const terminator = entryDataBuffer.readUInt16LE(16);

                    if (terminator !== 0xffff) {
                        throw new Error(
                            `Invalid VPK directory entry terminator in ${inputFilePath}: ${path}/${filename}.${ext}`
                        );
                    }

                    if (treeParseOffset + preloadBytes > treeSize) {
                        throw new Error(`Corrupted VPK preload data: ${inputFilePath}`);
                    }

                    const preloadData = treeBuffer.subarray(
                        treeParseOffset,
                        treeParseOffset + preloadBytes,
                    );
                    treeParseOffset += preloadBytes;

                    if (archiveIndex !== 0x7fff && entryLength > 0) {
                        throw new Error(
                            `Unsupported split VPK entry in ${inputFilePath}: ${path}/${filename}.${ext}`
                        );
                    }

                    entries.push({
                        sourceFilePath: inputFilePath,
                        originalDataOffset,
                        ext,
                        path,
                        filename,
                        crc,
                        preloadBytes,
                        preloadData,
                        archiveIndex,
                        entryOffset,
                        entryLength,
                    });
                }
            }
        }

        return entries;
    } finally {
        if (inputFile) {
            await inputFile.close();
        }
    }
}

/**
 * 根据 entry 列表构建 VPK v1 目录树。
 * @param {Array<any>} entries
 * @returns {Buffer}
 */
function buildVpkV1Tree(entries) {
    const treeStructure = new Map();

    for (const entry of entries) {
        if (!treeStructure.has(entry.ext)) {
            treeStructure.set(entry.ext, new Map());
        }

        const pathMap = treeStructure.get(entry.ext);

        if (!pathMap.has(entry.path)) {
            pathMap.set(entry.path, []);
        }

        pathMap.get(entry.path).push(entry);
    }

    const newTreeParts = [];

    for (const [ext, pathMap] of treeStructure) {
        newTreeParts.push(Buffer.from(ext + '\0', 'utf8'));

        for (const [vpkPath, pathEntries] of pathMap) {
            newTreeParts.push(Buffer.from(vpkPath + '\0', 'utf8'));

            for (const entry of pathEntries) {
                newTreeParts.push(Buffer.from(entry.filename + '\0', 'utf8'));

                const entryData = Buffer.alloc(18);
                let offset = 0;

                offset = entryData.writeUInt32LE(entry.crc, offset);
                offset = entryData.writeUInt16LE(entry.preloadBytes, offset);
                offset = entryData.writeUInt16LE(0x7fff, offset);
                offset = entryData.writeUInt32LE(entry.newOffset, offset);
                offset = entryData.writeUInt32LE(entry.entryLength, offset);
                entryData.writeUInt16LE(0xffff, offset);

                newTreeParts.push(entryData);

                if (entry.preloadBytes > 0) {
                    newTreeParts.push(entry.preloadData);
                }
            }

            newTreeParts.push(Buffer.from('\0', 'utf8'));
        }

        newTreeParts.push(Buffer.from('\0', 'utf8'));
    }

    newTreeParts.push(Buffer.from('\0', 'utf8'));

    return Buffer.concat(newTreeParts);
}

/**
 * 合并多个单文件 VPK v1。
 *
 * 会将输入 VPK 中的所有文件流式复制到输出 VPK。
 * 如果 VPK 内部完整路径相同，则后面的输入文件覆盖前面的输入文件，也就是 last wins。
 *
 * @param {string[]} inputVpkPaths - 输入 VPK 文件路径数组，数组越靠后的 VPK 优先级越高。
 * @param {string} outputFilePath - 合并后输出 VPK 路径。
 * @returns {Promise<void>}
 */
export async function mergeVpks(inputVpkPaths, outputFilePath) {
    if (!Array.isArray(inputVpkPaths) || inputVpkPaths.length === 0) {
        throw new Error('inputVpkPaths must be a non-empty array.');
    }

    const resolvedOutputPath = pathModule.resolve(outputFilePath);
    const resolvedInputPaths = inputVpkPaths.map(inputPath => pathModule.resolve(inputPath));

    if (resolvedInputPaths.includes(resolvedOutputPath)) {
        throw new Error('outputFilePath must not be the same as any input VPK path.');
    }

    let outputFileStream;

    try {
        console.log(`Starting VPK merge: ${inputVpkPaths.length} input file(s).`);

        const mergedEntriesByKey = new Map();

        for (const inputVpkPath of inputVpkPaths) {
            const entries = await readVpkV1Entries(inputVpkPath);
            console.log(`Parsed ${entries.length} entries from: ${inputVpkPath}`);

            for (const entry of entries) {
                const key = getVpkEntryKey(entry);

                // last wins:
                // 后面的 VPK 里出现同名文件时，覆盖前面的 entry。
                // delete 再 set 可以让最终目录树顺序也更接近“最后获胜”的顺序。
                if (mergedEntriesByKey.has(key)) {
                    mergedEntriesByKey.delete(key);
                }

                mergedEntriesByKey.set(key, entry);
            }
        }

        let newCurrentDataOffset = 0;

        const mergedEntries = Array.from(mergedEntriesByKey.values()).map(entry => {
            const newEntry = {
                ...entry,
                newOffset: newCurrentDataOffset,
            };

            newCurrentDataOffset += entry.entryLength;
            return newEntry;
        });

        const newTreeBuffer = buildVpkV1Tree(mergedEntries);

        const newHeaderBuffer = Buffer.alloc(12);
        newHeaderBuffer.writeUInt32LE(0x55aa1234, 0);
        newHeaderBuffer.writeUInt32LE(1, 4);
        newHeaderBuffer.writeUInt32LE(newTreeBuffer.length, 8);

        const outputDir = pathModule.dirname(outputFilePath);

        if (outputDir && outputDir !== '.') {
            await fsp.mkdir(outputDir, { recursive: true });
        }

        console.log(`Writing merged VPK to: ${outputFilePath}`);

        outputFileStream = fs.createWriteStream(outputFilePath);

        const writeStreamLifecycle = new Promise((resolve, reject) => {
            outputFileStream.on('finish', resolve);
            outputFileStream.on('error', reject);
        });

        await writeBuffer(outputFileStream, newHeaderBuffer);
        await writeBuffer(outputFileStream, newTreeBuffer);

        console.log(`Streaming ${mergedEntries.length} merged file(s)...`);

        for (const entry of mergedEntries) {
            await streamFileRangeToOutput(
                entry.sourceFilePath,
                entry.originalDataOffset + entry.entryOffset,
                entry.entryLength,
                outputFileStream,
            );
        }

        outputFileStream.end();
        await writeStreamLifecycle;

        console.log(`VPK merge completed successfully. Kept ${mergedEntries.length} file(s).`);
    } catch (error) {
        console.error('An error occurred during VPK merge:', error);

        if (outputFileStream && !outputFileStream.destroyed) {
            outputFileStream.destroy();
        }

        if (fs.existsSync(outputFilePath)) {
            await fsp.unlink(outputFilePath).catch(err =>
                console.error('Failed to clean up output file:', err),
            );
        }

        throw error;
    }
}

/**
 * 处理 VPK v1 文件，移除指定后缀或文件名含非ASCII字符的文件后，重新打包成一个新的 VPK 文件。
 * 该函数使用流式处理文件内容，以优化内存使用。
 * @param {string} inputFilePath - 待处理的 VPK 文件路径。
 * @param {string} outputFilePath - 新生成的 VPK 文件的输出路径。
 * @returns {Promise<void>} 当处理完成时 resolve 的 Promise。
 */
export async function processVpk(inputFilePath, outputFilePath) {
    console.log(`Starting VPK processing for: ${inputFilePath}`);

    const excludedExtensions = new Set(['wav', 'mp3', 'vtf', 'vmf', 'vmx']);
    // 正则表达式，用于检测非 ASCII 字符
    const nonAsciiRegex = /[^\x00-\x7F]/;
    let inputFile;

    try {
        // 步骤 1, 2, 3, 4 保持不变...
        inputFile = await fsp.open(inputFilePath, 'r');
        const headerBuffer = Buffer.alloc(12);
        await inputFile.read(headerBuffer, 0, 12, 0);
        const signature = headerBuffer.readUInt32LE(0);
        const version = headerBuffer.readUInt32LE(4);
        const treeSize = headerBuffer.readUInt32LE(8);
        if (signature !== 0x55aa1234 || version !== 1) {
            throw new Error('Invalid or unsupported VPK file format. Only VPK v1 is supported.');
        }
        console.log(`VPK Version 1 header validated. Tree size: ${treeSize} bytes.`);
        const originalTreeOffset = 12;
        const originalDataOffset = originalTreeOffset + treeSize;
        const treeBuffer = Buffer.alloc(treeSize);
        await inputFile.read(treeBuffer, 0, treeSize, originalTreeOffset);
        const filteredEntries = [];
        let treeParseOffset = 0;
        console.log('Parsing directory tree and filtering files...');
        while (treeParseOffset < treeSize) {
            const { str: ext, length: extLen } = readNullTerminatedString(treeBuffer, treeParseOffset);
            treeParseOffset += extLen;
            if (ext.length === 0) break;
            while (treeParseOffset < treeSize) {
                const { str: path, length: pathLen } = readNullTerminatedString(treeBuffer, treeParseOffset);
                treeParseOffset += pathLen;
                if (path.length === 0) break;
                while (treeParseOffset < treeSize) {
                    const { str: filename, length: fileLen } = readNullTerminatedString(treeBuffer, treeParseOffset);
                    treeParseOffset += fileLen;
                    if (filename.length === 0) break;
                    const entryDataBuffer = treeBuffer.subarray(treeParseOffset, treeParseOffset + 18);
                    treeParseOffset += 18;

                    // 检查文件名是否包含非 ASCII 字符
                    if (nonAsciiRegex.test(filename)) {
                        throw new Error("Got Non-ASCII Filename");
                    }

                    // 如果文件后缀未被过滤，则保留该文件
                    if (!excludedExtensions.has(ext.toLowerCase())) {
                        filteredEntries.push({
                            ext, path, filename,
                            crc: entryDataBuffer.readUInt32LE(0),
                            preloadBytes: entryDataBuffer.readUInt16LE(4),
                            entryOffset: entryDataBuffer.readUInt32LE(8),
                            entryLength: entryDataBuffer.readUInt32LE(12),
                        });
                    }
                }
            }
        }
        console.log(`Found ${filteredEntries.length} files to keep.`);
        console.log('Building new directory tree...');
        let newCurrentDataOffset = 0;
        const newEntriesForTree = filteredEntries.map(entry => {
            const newEntry = { ...entry, newOffset: newCurrentDataOffset };
            newCurrentDataOffset += entry.entryLength;
            return newEntry;
        });
        const treeStructure = {};
        for (const entry of newEntriesForTree) {
            if (!treeStructure[entry.ext]) treeStructure[entry.ext] = {};
            if (!treeStructure[entry.ext][entry.path]) treeStructure[entry.ext][entry.path] = [];
            treeStructure[entry.ext][entry.path].push(entry);
        }
        const newTreeParts = [];
        for (const ext in treeStructure) {
            newTreeParts.push(Buffer.from(ext + '\0', 'utf8'));
            for (const path in treeStructure[ext]) {
                newTreeParts.push(Buffer.from(path + '\0', 'utf8'));
                for (const entry of treeStructure[ext][path]) {
                    newTreeParts.push(Buffer.from(entry.filename + '\0', 'utf8'));
                    const entryData = Buffer.alloc(18);
                    let offset = 0;
                    offset = entryData.writeUInt32LE(entry.crc, offset);
                    offset = entryData.writeUInt16LE(entry.preloadBytes, offset);
                    offset = entryData.writeUInt16LE(0x7fff, offset); // Archive index, 0x7fff for _dir.vpk
                    offset = entryData.writeUInt32LE(entry.newOffset, offset);
                    offset = entryData.writeUInt32LE(entry.entryLength, offset);
                    entryData.writeUInt16LE(0xFFFF, offset); // Terminator
                    newTreeParts.push(entryData);
                }
                newTreeParts.push(Buffer.from('\0', 'utf8'));
            }
            newTreeParts.push(Buffer.from('\0', 'utf8'));
        }
        newTreeParts.push(Buffer.from('\0', 'utf8'));
        const newTreeBuffer = Buffer.concat(newTreeParts);
        const newTreeSize = newTreeBuffer.length;

        // 5. 流式写入新的 VPK 文件
        console.log(`Writing new VPK file to: ${outputFilePath}`);
        const outputFileStream = fs.createWriteStream(outputFilePath);

        const writeStreamLifecycle = new Promise((resolve, reject) => {
            outputFileStream.on('finish', resolve);
            outputFileStream.on('error', reject);
        });

        // 5a. 写入新文件头
        const newHeaderBuffer = Buffer.alloc(12);
        newHeaderBuffer.writeUInt32LE(0x55aa1234, 0);
        newHeaderBuffer.writeUInt32LE(1, 4);
        newHeaderBuffer.writeUInt32LE(newTreeSize, 8);
        outputFileStream.write(newHeaderBuffer);

        // 5b. 写入新目录树
        outputFileStream.write(newTreeBuffer);

        // 5c. 逐个流式写入文件数据
        console.log('Streaming file data...');
        for (const entry of newEntriesForTree) {
            if (entry.entryLength === 0) {
                console.warn(`Skipping an empty file: ${entry.path}/${entry.filename}.${entry.ext}`);
                continue;
            }
            const readStream = fs.createReadStream(inputFilePath, {
                start: originalDataOffset + entry.entryOffset,
                end: originalDataOffset + entry.entryOffset + entry.entryLength - 1,
            });

            const pipePromise = new Promise((resolve, reject) => {
                readStream.on('end', resolve);
                readStream.on('error', reject);
                readStream.pipe(outputFileStream, { end: false });
            });
            await pipePromise;
        }

        outputFileStream.end();

        await writeStreamLifecycle;

        console.log('VPK processing completed successfully.');

    } catch (error) {
        console.error('An error occurred during VPK processing:', error);
        if (fs.existsSync(outputFilePath)) {
            await fsp.unlink(outputFilePath).catch(err => console.error('Failed to clean up output file:', err));
        }
        throw error;
    } finally {
        if (inputFile) {
            await inputFile.close();
        }
    }
}