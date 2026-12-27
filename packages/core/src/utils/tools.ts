import { getEmojis } from 'unicode-emoji'
import { ConfigDiscord } from '@gmod/config'
import prisma from '@gmod/infra-prisma'
import { type Request, type Response } from 'express'
import { isIP } from 'node:net'

export function getRandomDiscordRelay() {
  return ConfigDiscord.relayUrl
}

export function getEmojiVersion(emoji: string) {
  const emojis = getEmojis()
  const emojiData = emojis.find((e) => e.emoji === emoji)
  if (emojiData) {
    return emojiData.version
  } else {
    return null
  }
}

export function badArgument(list: any[]) {
  let valid = true
  const failedArg = []

  for (let i = 0; i < list.length; i++) {
    if (list[i] === undefined) {
      valid = false
      failedArg.push(i)
    }
  }

  if (!valid) {
    return failedArg.join(', ')
  }

  return false
}

export function ipGetIP(ip: string) {
  if (isIP(ip)) return ip
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip)
  if (bracketed && isIP(bracketed[1])) return bracketed[1]
  const ipv4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip)
  if (ipv4WithPort && isIP(ipv4WithPort[1]) === 4) return ipv4WithPort[1]
  return ip
}

export async function addNotification(discordID: string, type: string, message: string) {
  // TODO send notification to websocket for webpanel user
  await prisma.gm_users_notifications.create({
    data: {
      discordID,
      type,
      message,
    },
  })
}

export function todoControllers(req: Request, res: Response) {
  return res.status(501).send({
    error: 'Not Implemented',
  })
}

async function fetchLastTag() {
  return await fetch('https://api.github.com/repos/gmod-integration/gmod-integration/tags')
    .then((response) => response.json())
    .then((data) => {
      return data[0].name
    })
    .catch((error) => {
      console.error('Error:', error)
      return 'Unknown'
    })
}

// update every 10 min
export let lastGmodIntegrationTag = await fetchLastTag()
setInterval(
  async () => {
    lastGmodIntegrationTag = await fetchLastTag()
  },
  1000 * 60 * 10,
)

/*
 * Compare two versions
 * @param {string} version1
 * @param {string} version2
 * @returns {number} 1 if version1 > version2, -1 if version1 < version2, 0 if version1 === version2
 * @example
 * versionComparator('1.0.0', '1.0.1') // -1
 * versionComparator('1.0.1', '1.0.0') // 1
 * versionComparator('1.0.0', '1.0.0') // 0
 */
export function versionComparator(version1: string, version2: string) {
  const parse = (value: string) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value)
    if (!match) return null
    const parts = match.slice(1).map(Number)
    return parts.every(Number.isSafeInteger) ? parts : null
  }
  const v1 = parse(version1)
  const v2 = parse(version2)
  if (!v1 || !v2) return 0

  for (let i = 0; i < v1.length; i++) {
    if (v1[i] > v2[i]) {
      return 1
    } else if (v1[i] < v2[i]) {
      return -1
    }
  }

  return 0
}
