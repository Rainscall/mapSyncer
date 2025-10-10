import { getMetadata, putMetadata, getMapList, confirm } from "./utils.js";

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
    e.ETag = mapList.find(i => i.Key == e.key).ETag
}

console.log(metadata);
if (!(await confirm('确认写入？'))) {
    process.exit();
}
await putMetadata(metadata);
console.log('完成');