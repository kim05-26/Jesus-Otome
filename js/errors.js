/* 화면에 보여 줄 오류. permanent = 다시 눌러도 소용없는 오류(새로고침·설정 필요) */
export class ApiError extends Error {
  constructor(code, message, detail, status, permanent = false) {
    super(message);
    this.code = code;
    this.detail = detail;
    this.status = status;
    this.permanent = permanent;
  }
}
