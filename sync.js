import config from "./config.js";
import fs from 'fs';
import { getMapList, getMetadata, getZipFileNamesFromUrl, putMetadata } from "./utils.js";
import path from "path";
import fetch from "node-fetch";
import unzipper from "unzipper";
import il from 'iconv-lite';
import { mergeVpks, processVpk } from "./vpkProcessor.js";
import { requestProofOfWork } from "./powClient.js";

export async function sync() {
    let metadata = await getMetadata();
    const mapList = await getMapList();

    let s3EndpointProfile = config.s3Endpoints[metadata.s3Endpoint || 'CN']
    let mapsToDownload = metadata.required_map_keys;
    let downloadedMaps = metadata.downloaded_maps;

    console.log('正在验证：', mapsToDownload);

    // 过滤出需要下载的地图（ETag 变化或未下载）
    mapsToDownload = mapsToDownload.filter(key => {
        const mapItem = mapList.find(e => e.Key === key);
        if (!mapItem || mapItem.ETag === null) return false;
        const old = downloadedMaps?.find(e => e.key === key);
        return !old || old.ETag !== mapItem.ETag;
    });

    if (!mapsToDownload.length) {
        console.log('无需进行同步');
        return;
    }

    console.log('需要下载的地图：', mapsToDownload);

    let totalSaved = 0;

    for (const key of mapsToDownload) {
        const mapItem = mapList.find(e => e.Key === key);
        const newETag = mapItem.ETag;
        let powPromise;
        if (s3EndpointProfile.powRequired) {
            powPromise = requestProofOfWork('generateGetSignedUrl')
        }

        // 1. 删除旧版本文件（如果存在）
        const oldMap = downloadedMaps.find(e => e.key === key);
        if (oldMap) {
            console.log(`删除旧版本文件：${key}`);
            for (const file of oldMap.extractedFiles) {
                await fs.promises.rm(path.join(config.files.mapPath, file)).catch(err => {
                    console.warn(`未能删除旧文件：${file}`, err);
                });
            }
            // 从元数据中移除旧记录（后面会重新添加）
            metadata.downloaded_maps = metadata.downloaded_maps.filter(e => e.key !== key);
        }

        // 2. 下载 ZIP
        console.log(`正在下载：${key}`);
        const zipFilePath = path.join(config.files.mapPath, path.basename(key));

        let url
        if (s3EndpointProfile.powRequired) {
            let { nonce, salt } = await powPromise;
            console.log('PoW: ', salt, nonce)
            url = await fetch(`${config.l4d2ListEndpoint}/storage/generateSignedUrl/get`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    'User-Agent': 'MapSyncer',
                },
                body: JSON.stringify({
                    key: decodeURI(key),
                    nonce,
                    salt,
                }),
            })
                .then((r) => r.json())
                .then((r) => r.message);
        } else {
            url = `${s3EndpointProfile.endpoint}/${key}`
        }

        const response = await fetch(url);

        await new Promise((resolve, reject) => {
            const writeStream = fs.createWriteStream(zipFilePath);
            response.body.pipe(writeStream);
            response.body.on('error', reject);
            writeStream.on('finish', resolve);
        });

        // 3. 解压并收集解压出的文件名
        console.log('下载完成，正在解压');
        let extractedFiles = [];

        await new Promise((resolve, reject) => {
            fs.createReadStream(zipFilePath)
                .pipe(unzipper.Parse())
                .on('entry', entry => {
                    const isUnicode = entry.props.flags.isUnicode;
                    const fileName = isUnicode ? entry.path : il.decode(entry.props.pathBuffer, 'gbk');
                    extractedFiles.push(fileName); // 收集文件名
                    entry.pipe(fs.createWriteStream(path.join(config.files.mapPath, fileName)));
                })
                .on('error', reject)
                .on('finish', resolve);
        });

        // 删除 ZIP 文件
        await fs.promises.rm(zipFilePath);
        console.log(`解压完成`);

        let nonVpkFiles = extractedFiles.filter(e => !/\.vpk$/i.test(e))
        extractedFiles = extractedFiles.filter(e => /\.vpk$/i.test(e))

        nonVpkFiles.forEach(e => {
            fs.promises.rm(path.join(config.files.mapPath, e)).catch(e => { console.log('[WARN] 未能删除非 VPK 文件 ' + e) })
        })

        // 4. 处理 .vpk 文件（从解压出的文件名中筛选）
        for (const file of extractedFiles) {
            const tempFilePath = path.join(config.files.mapPath, `#temp#${file}`);
            const finalFilePath = path.join(config.files.mapPath, file);

            await fs.promises.rename(finalFilePath, tempFilePath);

            const beforeCompress = (await fs.promises.stat(tempFilePath)).size;
            console.log('正在压缩：', file);

            try {
                await processVpk(tempFilePath, finalFilePath);
                await fs.promises.rm(tempFilePath);
                const saved = (beforeCompress - (await fs.promises.stat(finalFilePath)).size) / 1024 / 1024;
                totalSaved += saved;
                console.log(`此VPK节省 ${saved.toFixed(2)} MiB`);
            } catch (error) {
                console.log(error);
                console.log('压缩失败，回滚操作');
                await fs.promises.rename(tempFilePath, finalFilePath);
            }
        }
        console.log(`压缩完成`);

        if (extractedFiles.length > 1) {
            const mergedFileName = `[merged]${path.basename(key).replace(/^【map】|\.zip$/ig, '')}.vpk`
            await mergeVpks(extractedFiles.map(e => path.join(config.files.mapPath, e)), path.join(config.files.mapPath, mergedFileName))
            extractedFiles.forEach(e => {
                fs.promises.rm(path.join(config.files.mapPath, e)).catch(e => { console.log('[WARN] 未能删除非 VPK 文件 ' + e) })
            })
            extractedFiles = [mergedFileName]
            console.log(`合并完成\n`);
        } else {
            console.log(`跳过合并\n`);
        }


        // 5. 更新元数据
        metadata.downloaded_maps.push({
            key,
            ETag: newETag,
            extractedFiles, // 保存解压出的文件名，供下次删除使用
        });

        await putMetadata(metadata);
    }

    console.log(`同步完成，共节省 ${totalSaved.toFixed(2)} MiB`);
    await putMetadata(metadata);
}
