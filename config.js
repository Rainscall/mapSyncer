import path from 'node:path';

const root = import.meta.dirname;

// 环境变量优先, 一份程序给几个服务器用时不用改这个文件
const config = {
    l4d2ListEndpoint: process.env.MAPSYNCER_API ?? 'https://api.kitasoda.com',
    files: {
        metadataFilePath: process.env.MAPSYNCER_METADATA ?? path.join(root, 'metadata', 'metadata.json'),
        mapPath: process.env.MAPSYNCER_MAP_PATH ?? path.join(root, '../left4dead2/addons/workshop'),
    },
};

export default config;
