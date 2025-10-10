import { getMetadata, putMetadata, getMapList, confirm, removeRequiredMaps } from "./utils.js";

let metadata = await getMetadata();
if (!metadata.downloaded_maps.length || metadata.downloaded_maps[0].ETag) {
    console.log('无需迁移')
    process.exit();
}

if (!(await confirm('将默认所有本地地图为最新版，要继续吗？'))) {
    process.exit();
}

const mapList = await getMapList();

for (let i = 0; i < metadata.downloaded_maps.length; i++) {
    const e = metadata.downloaded_maps[i];
    e.lastModified = void 0;
    let profile = mapList.find(i => i.Key == e.key);
    if (!profile) {
        if (await confirm(`未找到 ${e.key.split('】')[1].replace('.zip', '')}，是否删除？`)) {
            await removeRequiredMaps(false, [e.key])
        }
        e.ETag = null
    } else {
        e.ETag = profile.ETag
    }
}

console.log(metadata);
if (!(await confirm('确认写入？'))) {
    process.exit();
}
await putMetadata(metadata);
console.log('完成');