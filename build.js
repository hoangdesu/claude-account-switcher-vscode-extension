// Packs the extension into a .vsix without needing vsce, on any platform.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, 'claude-account-switcher.vsix');
const { version } = require('./package.json');

const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="svg" ContentType="image/svg+xml"/>
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
</Types>
`;

const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="claude-account-switcher" Version="${version}" Publisher="local"/>
    <DisplayName>Claude Account Switcher</DisplayName>
    <Description xml:space="preserve">Sidebar panel that shows usage for each Claude Code account and switches between them.</Description>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.90.0"/>
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
  </Assets>
</PackageManifest>
`;

// Entries are stored uncompressed: the whole extension is a few kilobytes.
function zip(entries) {
    const files = [];
    const directory = [];
    let offset = 0;
    for (const [name, content] of entries) {
        const data = Buffer.from(content);
        const nameBytes = Buffer.from(name);
        // Shared by both headers: version, flags, method, time, date (1980-01-01), crc, sizes, name and extra length.
        const common = Buffer.alloc(26);
        common.writeUInt16LE(20, 0);
        common.writeUInt16LE(0x21, 8);
        common.writeUInt32LE(zlib.crc32(data), 10);
        common.writeUInt32LE(data.length, 14);
        common.writeUInt32LE(data.length, 18);
        common.writeUInt16LE(nameBytes.length, 22);
        const local = Buffer.concat([Buffer.from('PK\x03\x04'), common, nameBytes, data]);
        const position = Buffer.alloc(14);
        position.writeUInt32LE(offset, 10);
        directory.push(Buffer.from('PK\x01\x02\x14\x00'), common, position, nameBytes);
        files.push(local);
        offset += local.length;
    }
    const central = Buffer.concat(directory);
    const end = Buffer.alloc(22);
    end.write('PK\x05\x06');
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(central.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...files, central, end]);
}

const sources = ['package.json', 'extension.js', 'media/icon.svg'];
fs.writeFileSync(OUT, zip([
    ['[Content_Types].xml', contentTypes],
    ['extension.vsixmanifest', manifest],
    ...sources.map((file) => [`extension/${file}`, fs.readFileSync(path.join(__dirname, file))]),
]));
console.log(OUT);
