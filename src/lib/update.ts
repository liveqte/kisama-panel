// src/lib/update.ts
import { AgentClient } from './agent-client';
import {
  uploadFileInChunks,
  parsePathAndFilename,
  type UploadProgressPayload
} from './upload-chunk';
import { isVersionAtLeast } from './version';
import {
  AGENT_REPO,
  fetchLatestReleaseTag,
  PY_PLACEHOLDER_REGEX,
  JS_PLACEHOLDER_REGEX,
  toPythonUnicodeEscape
} from './agent-source';

// ==================== 配置与常量定义 ====================

export type AgentType = 'nodejs' | 'python' | 'go' | 'java' | 'unknown';

/** 兼容别名：上传进度负载统一由 upload-chunk 引擎定义 */
export type UpdateProgressPayload = UploadProgressPayload;

// ==================== 🚀 外部可直接调用公共业务核心接口 ====================

/**
 * 分布式自适应参数注入型核心热升级执行器 (双通道智能分流版)
 */
export async function executeAgentUpdate(
  client: AgentClient,
  globalConfig: { ecdsaPublicKey?: string; eciesPublicKey?: string; ecdsaPrivateKey?: string; eciesPrivateKey?: string },
  options: { agentType: string; primaryFile: string; secondaryFile?: string }, 
  onStatusChange?: (status: string, payload?: UpdateProgressPayload) => void
): Promise<boolean> {
  
  const ecdsaPublicKey = globalConfig.ecdsaPublicKey || globalConfig.ecdsaPrivateKey || '';
  const eciesPublicKey = globalConfig.eciesPublicKey || globalConfig.eciesPrivateKey || '';

  if (!ecdsaPublicKey || !eciesPublicKey) {
    throw new Error('更新中止：控制端全局公钥上下文为空，无法完成特征动态编译织入');
  }

  // 🚀 阶段 0：全自动远端探针版本特征在线审计与通道决断
  onStatusChange?.('正在动态审计远端代理端版本特征...');
  let useRaw = false;
  try {
    const baseInfo = await client.getBaseInfo();
    const currentVersion = baseInfo.version || '0.0.0';
    useRaw = isVersionAtLeast(currentVersion, '0.3.0');
    if (useRaw) {
      onStatusChange?.(`查核通过：当前探针版本为 ${currentVersion}，全自动激活 /api/fileraw 高性能裸流直传通道 ⚡`);
    } else {
      onStatusChange?.(`查核提示：当前探针为老版本 ${currentVersion}，升级过程自动平滑降级至 Base64 编码分块通道 ⚠️`);
    }
  } catch (err) {
    console.warn('[Update Speedway] 远端版本在线审计受限，安全起见自动回落至 Base64 兼容导轨:', err);
  }

  onStatusChange?.('正在获取云端最新源码轨道...');
  const latestTag = await fetchLatestReleaseTag();
  
  const agentType = options.agentType;
  const rawBase = `https://raw.githubusercontent.com/${AGENT_REPO}/${latestTag}`;

  switch (agentType) {
    case 'nodejs': {
      onStatusChange?.(`Node.js 轨道：正在编译打包并准备推送至远端目标位置...`);
      const jsRes = await fetch(`${rawBase}/js/agent_obs.js`);
      const pkgRes = await fetch(`${rawBase}/js/package.json`);
      if (!jsRes.ok || !pkgRes.ok) throw new Error('拉取远程 Node.js 源码失败');

      let jsContent = await jsRes.text();
      const pkgContent = await pkgRes.text();

      jsContent = jsContent.replace(JS_PLACEHOLDER_REGEX.ECDSA, JSON.stringify(ecdsaPublicKey));
      jsContent = jsContent.replace(JS_PLACEHOLDER_REGEX.ECIES, JSON.stringify(eciesPublicKey));

      const jsBlob = new Blob([jsContent], { type: 'text/javascript' });
      const pkgBlob = new Blob([pkgContent], { type: 'application/json' });

      onStatusChange?.(`正在热重写远端主实体：${options.primaryFile}`);
      // 💡 传入 useRaw 控制是否开启二进制直传
      await uploadFileInChunks(client, options.primaryFile, jsBlob, useRaw, (p) => onStatusChange?.('index.js 灌录中', p));
      
      if (options.secondaryFile) {
        const { path } = parsePathAndFilename(options.primaryFile);
        const targetPkgPath = `${path}${options.secondaryFile}`;
        onStatusChange?.(`正在热重写环境依赖配置：${targetPkgPath}`);
        await uploadFileInChunks(client, targetPkgPath, pkgBlob, useRaw, (p) => onStatusChange?.('package.json 灌录中', p));
      }
      break;
    }

    case 'python': {
      onStatusChange?.('Python 轨道：正在从云端调取并转译主环境特征...');
      const pyRes = await fetch(`${rawBase}/py/agent_obs.py`);
      const reqRes = await fetch(`${rawBase}/py/requirements.txt`);
      if (!pyRes.ok || !reqRes.ok) throw new Error('拉取远程 Python 源码失败');

      let pyContent = await pyRes.text();
      const reqContent = await reqRes.text();

      const unicodeEcdsa = toPythonUnicodeEscape(ecdsaPublicKey);
      const unicodeEcies = toPythonUnicodeEscape(eciesPublicKey);
      
      pyContent = pyContent.replace(PY_PLACEHOLDER_REGEX.ECDSA, `or codecs.decode('${unicodeEcdsa}', 'unicode_escape')`);
      pyContent = pyContent.replace(PY_PLACEHOLDER_REGEX.ECIES, `or codecs.decode('${unicodeEcies}', 'unicode_escape')`);

      const pyBlob = new Blob([pyContent], { type: 'text/x-python' });
      const reqBlob = new Blob([reqContent], { type: 'text/plain' });

      onStatusChange?.(`正在热重写远端主脚本：${options.primaryFile}`);
      // 💡 传入 useRaw 控制是否开启二进制直传
      await uploadFileInChunks(client, options.primaryFile, pyBlob, useRaw, (p) => onStatusChange?.('主脚本灌录中', p));
      
      if (options.secondaryFile) {
        const { path } = parsePathAndFilename(options.primaryFile);
        const targetReqPath = `${path}${options.secondaryFile}`;
        onStatusChange?.(`正在热重写依赖配置：${targetReqPath}`);
        await uploadFileInChunks(client, targetReqPath, reqBlob, useRaw, (p) => onStatusChange?.('requirements.txt 灌录中', p));
      }
      break;
    }

    case 'go': {
      onStatusChange?.('Go 静态编译轨道：正在拉取全新的预编译核心二进制流...');
      const goRes = await fetch(`${rawBase}/go/agent`);
      if (!goRes.ok) throw new Error('拉取远程 Go 核心可执行程序失败');

      const goBlob = await goRes.blob();
      onStatusChange?.(`正在向远端流式覆盖编译包：${options.primaryFile}`);
      // 💡 传入 useRaw 控制是否开启二进制直传
      await uploadFileInChunks(client, options.primaryFile, goBlob, useRaw, (p) => onStatusChange?.('Go二进制核心分块上传中', p));
      break;
    }

    case 'java': {
      onStatusChange?.('Java 字节码轨道：正在调取混淆重构版 server.jar...');
      const javaRes = await fetch(`${rawBase}/java/target/kisama-agent-java-0.1.0-obfuscated.jar`);
      if (!javaRes.ok) throw new Error('拉取远程 Java 核心 Jar 包失败');

      const javaBlob = await javaRes.blob();
      onStatusChange?.(`正在向远端流式覆盖组件包：${options.primaryFile}`);
      // 💡 传入 useRaw 控制是否开启二进制直传
      await uploadFileInChunks(client, options.primaryFile, javaBlob, useRaw, (p) => onStatusChange?.('Java核心Jar包分块上传中', p));
      break;
    }
  }

  onStatusChange?.('🎉 远端目标资产热更新对齐全线大捷！');
  return true;
}