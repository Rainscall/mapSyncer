import path from 'path';
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const config = {
    l4d2ListEndpoint: 'https://api.kitasoda.com',
    s3Endpoints: {
        CN: {
            endpoint: "https://attachment.obs.cn-hz1.ctyun.cn",
            location: "中国浙江",
            desc: "Ctyun OBS",
            powRequired: true,
        },
        HK: {
            endpoint: "https://kos.cn-hongkong.kitasoda.com/kita",
            location: "中国香港",
            desc: "KitaSoda KOS",
            powRequired: false,
        },
        US: {
            endpoint: "https://storage.kitasoda.com",
            location: "美国西部",
            desc: "CloudFlare R2",
            powRequired: false,
        },
    },
    files: {
        metadataFilePath: path.join(__dirname, 'metadata', 'metadata.json'),
        mapPath: path.join(__dirname, '../left4dead2/addons/workshop'),
        // mapPath: path.join(__dirname, 'left4dead2/addons/workshop'),
    }
}

export default config